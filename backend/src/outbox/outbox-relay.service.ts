import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SanitizedLogger } from '../common/logging/sanitized-logger';
import { MetricsService } from '../monitoring/metrics.service';
import { SYNTHETIC_WEBHOOK_EVENT, WebhookService } from '../webhook/webhook.service';
import { OutboxPublisherService } from './outbox-publisher.service';
import { OutboxService } from './outbox.service';
import { OutboxEventDispatcher } from './outbox-event-dispatcher.service';
import { OutboxEvent } from './outbox.types';
import { config } from '../config/env.config';
import { CorrelationIdStore } from '../common/logging/correlation-id.store';
import { runWithRequestContext } from '../common/logging/request-context';
import { Optional } from '@nestjs/common';

/** Background relay for at-least-once outbox delivery. */
@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new SanitizedLogger(OutboxRelayService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly outbox: OutboxService,
    private readonly publisher: OutboxPublisherService,
    private readonly webhookService: WebhookService,
    private readonly dispatcher: OutboxEventDispatcher,
    private readonly metrics: MetricsService,
    @Optional() private readonly correlationIdStore?: CorrelationIdStore,
  ) {}

  onModuleInit(): void {
    const interval = config.OUTBOX_RELAY_INTERVAL_MS;
    if (interval <= 0) return;
    this.timer = setInterval(() => {
      this.runOnce().catch(error => this.logger.error('Outbox relay failed', error));
    }, interval);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(): Promise<number> {
    const now = Date.now();
    const batchSize = config.OUTBOX_RELAY_BATCH_SIZE;
    const leaseMs = config.OUTBOX_RELAY_LEASE_MS;
    await this.outbox.reclaimExpired(now, batchSize);
    const events = await this.outbox.claimDue(now, leaseMs, batchSize);

    // Webhook deliveries retry with backoff against third-party servers, so they run alongside
    // the batch instead of holding up the events behind them.
    const webhookDeliveries: Promise<void>[] = [];

    for (const event of events) {
      const executeEvent = async () => {
        try {
          // Synthetic checks are for the standing webhook endpoint only (#1105); gateway and
          // worker-queue consumers must not see them.
          if (event.type === SYNTHETIC_WEBHOOK_EVENT) {
            webhookDeliveries.push(this.deliverWebhook(event));
            return;
          }
          // Publish first. If a later destination fails, redelivery is expected;
          // all destinations receive the stable dedupKey to collapse duplicates.
          await this.publisher.publish(event);
          // Skip sendWebhook for events that are already webhook fan-outs to prevent
          // perpetual re-spawning of webhook events into the same queue (#792).
          if (event.aggregateType !== 'webhook') {
            this.outbox.sendWebhook(null, event.type, event.payload, event.dedupKey);
          }
          await this.dispatcher.dispatch(event);
          // This relay and WebhookProcessor claim from the same queue. A webhook event claimed
          // here used to be marked delivered without ever being sent (#1105).
          if (event.aggregateType === 'webhook') {
            webhookDeliveries.push(this.deliverWebhook(event));
            return;
          }
          await this.markDelivered(event);
        } catch (error) {
          await this.retry(event, error);
        }
      };

      if (event.correlationId) {
        if (this.correlationIdStore) {
          await this.correlationIdStore.run(event.correlationId, () =>
            runWithRequestContext(event.correlationId!, executeEvent),
          );
        } else {
          await runWithRequestContext(event.correlationId, executeEvent);
        }
      } else {
        await executeEvent();
      }
    }

    await Promise.all(webhookDeliveries);
    return events.length;
  }

  private async deliverWebhook(event: OutboxEvent): Promise<void> {
    try {
      await this.webhookService.deliver(event.type, event.payload, event.dedupKey);
      await this.markDelivered(event);
    } catch (error) {
      await this.retry(event, error);
    }
  }

  private async markDelivered(event: OutboxEvent): Promise<void> {
    await this.outbox.markDelivered(event);
    this.metrics.increment('outbox_delivery_total', { result: 'delivered', type: event.type });
  }

  private async retry(event: OutboxEvent, error: unknown): Promise<void> {
    await this.outbox.retry(event, error);
    this.metrics.increment('outbox_delivery_total', {
      result: event.status === 'failed' ? 'failed' : 'retry',
      type: event.type,
    });
  }
}
