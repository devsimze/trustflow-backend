import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { Redis } from 'ioredis';
import { AlertStateTracker } from '../common/alerting/alert-state-tracker';
import { SanitizedLogger } from '../common/logging/sanitized-logger';
import { REDIS_CLIENT } from '../common/redis/redis.module';
import { config } from '../config/env.config';
import { MetricsService } from '../monitoring/metrics.service';
import { SYNTHETIC_WEBHOOK_EVENT, SyntheticWebhookData, WebhookService } from './webhook.service';

const UP_METRIC = 'synthetic_webhook_delivery_up';
const LAST_RUN_METRIC = 'synthetic_webhook_last_check_timestamp_seconds';
const CHECKS_METRIC = 'synthetic_webhook_checks_total';
const DURATION_METRIC = 'synthetic_webhook_delivery_duration_seconds';

const RECEIPT_KEY_PREFIX = 'synthetic:webhook:receipt:';
const RECEIPT_POLL_INTERVAL_MS = 500;
/** Receivers should reject old signatures; see docs/webhook-signatures.md. */
const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

export interface SyntheticWebhookStatus {
  /** `stale` means the check itself stopped running. */
  status: 'disabled' | 'pending' | 'ok' | 'failing' | 'stale';
  lastCheckedAt?: string;
  /** Time from enqueueing the last successful event to its arrival. */
  latencyMs?: number;
}

/**
 * End-to-end check of the webhook pipeline (#1105): queues a synthetic event the way real
 * events are queued, and waits for it to come back over HTTP at the standing test endpoint
 * (`POST /synthetic/webhook-delivery/receiver`). That covers the outbox, the relay worker,
 * signing and outbound HTTP, so a broken relay is noticed without a subscriber reporting it.
 *
 * The result is exported as metrics (alerted on in monitoring/prometheus/alerts.yml) and at
 * `GET /synthetic/webhook-delivery`. It is never reported through webhooks, because that is the
 * channel under test.
 */
@Injectable()
export class SyntheticWebhookCheckService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new SanitizedLogger(SyntheticWebhookCheckService.name);
  private readonly tracker = new AlertStateTracker(config.HEALTH_ALERT_REMINDER_MS);
  /** Receipts when Redis is not configured: token → expiry (epoch ms). */
  private readonly memoryReceipts = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private startedAt = Date.now();
  private last?: { ok: boolean; at: number; latencyMs?: number };

  constructor(
    private readonly webhook: WebhookService,
    private readonly metrics: MetricsService,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis: Redis | null = null,
  ) {}

  onModuleInit(): void {
    const url = config.SYNTHETIC_WEBHOOK_URL;
    const secret = config.SYNTHETIC_WEBHOOK_SECRET;
    if (!url || !secret) {
      this.logger.log('Synthetic webhook check disabled (SYNTHETIC_WEBHOOK_URL is not set)');
      return;
    }

    // Set even when this replica does not run checks: its relay may claim another's event.
    this.webhook.setSyntheticEndpoint({ url, secret });
    if (!this.enabled) return;

    this.metrics.registerHistogram(
      DURATION_METRIC,
      'Time from queueing a synthetic webhook event to receiving it',
      [0.5, 1, 2, 5, 10, 20, 30, 60, 120],
    );
    this.startedAt = Date.now();
    this.setLastRun(this.startedAt);

    this.timer = setInterval(() => void this.tick(), config.SYNTHETIC_WEBHOOK_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  private get enabled(): boolean {
    return Boolean(config.SYNTHETIC_WEBHOOK_URL) && config.SYNTHETIC_WEBHOOK_INTERVAL_MS > 0;
  }

  private async tick(): Promise<void> {
    if (this.running) return; // previous check still waiting; skip rather than overlap
    this.running = true;
    try {
      await this.runOnce();
    } finally {
      this.running = false;
    }
  }

  /** Runs one check and records its result. Resolves to whether the event arrived in time. */
  async runOnce(): Promise<boolean> {
    const token = randomUUID();
    const sentAt = Date.now();
    const expiresAt = sentAt + config.SYNTHETIC_WEBHOOK_TIMEOUT_MS;
    const data: SyntheticWebhookData = { token, expiresAt };

    let ok = false;
    let reason = `not received within ${config.SYNTHETIC_WEBHOOK_TIMEOUT_MS}ms`;
    try {
      await this.webhook.dispatch(SYNTHETIC_WEBHOOK_EVENT, data, token);
      ok = await this.waitForReceipt(token, expiresAt);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    // A shutdown cuts the wait short; that says nothing about the pipeline.
    if (!ok && this.stopped) return false;

    this.record(ok, Date.now() - sentAt, reason);
    return ok;
  }

  private async waitForReceipt(token: string, deadline: number): Promise<boolean> {
    while (!this.stopped) {
      if (await this.hasReceipt(token)) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>(resolve => {
        setTimeout(resolve, Math.min(RECEIPT_POLL_INTERVAL_MS, remaining)).unref?.();
      });
    }
    return false;
  }

  private record(ok: boolean, latencyMs: number, reason: string): void {
    const now = Date.now();
    this.last = { ok, at: now, ...(ok ? { latencyMs } : {}) };
    this.setLastRun(now);
    this.metrics.setGauge(UP_METRIC, ok ? 1 : 0);
    this.metrics.increment(CHECKS_METRIC, { result: ok ? 'success' : 'failure' });
    if (ok) this.metrics.observeHistogramMs(DURATION_METRIC, latencyMs);

    const decision = this.tracker.evaluate('webhook-delivery', !ok, now);
    if (decision === 'recovered') {
      this.logger.log('Synthetic webhook delivery recovered');
    } else if (decision !== 'none') {
      this.logger.error(`Synthetic webhook delivery failed: ${reason}`);
    }
  }

  private setLastRun(atMs: number): void {
    this.metrics.setGauge(LAST_RUN_METRIC, Math.floor(atMs / 1000));
  }

  getStatus(now: number = Date.now()): SyntheticWebhookStatus {
    if (!this.enabled) return { status: 'disabled' };

    const maxAgeMs = 2 * config.SYNTHETIC_WEBHOOK_INTERVAL_MS + config.SYNTHETIC_WEBHOOK_TIMEOUT_MS;
    const stale = now - (this.last?.at ?? this.startedAt) > maxAgeMs;
    if (!this.last) return { status: stale ? 'stale' : 'pending' };

    return {
      status: stale ? 'stale' : this.last.ok ? 'ok' : 'failing',
      lastCheckedAt: new Date(this.last.at).toISOString(),
      ...(this.last.latencyMs !== undefined ? { latencyMs: this.last.latencyMs } : {}),
    };
  }

  /**
   * Records a delivery to the standing endpoint. Returns false when it is not an authentic,
   * recent synthetic event.
   *
   * `body` is the parsed payload: the pipeline signs `JSON.stringify(payload)`, and
   * re-serializing the parsed object gives the same string.
   */
  async receive(body: unknown, signature: string | undefined): Promise<boolean> {
    const secret = config.SYNTHETIC_WEBHOOK_SECRET;
    if (!secret || !signature || !verifySignature(JSON.stringify(body), signature, secret)) {
      return false;
    }
    const { event, data } = body as { event?: unknown; data?: Partial<SyntheticWebhookData> };
    if (event !== SYNTHETIC_WEBHOOK_EVENT || typeof data?.token !== 'string') return false;

    await this.saveReceipt(data.token);
    return true;
  }

  private async saveReceipt(token: string): Promise<void> {
    const ttlMs = config.SYNTHETIC_WEBHOOK_TIMEOUT_MS * 2;
    if (this.redis) {
      // Shared, because the delivery may reach a different replica than the one checking.
      await this.redis.set(`${RECEIPT_KEY_PREFIX}${token}`, '1', 'PX', ttlMs);
      return;
    }
    const now = Date.now();
    for (const [key, expiresAt] of this.memoryReceipts) {
      if (expiresAt <= now) this.memoryReceipts.delete(key);
    }
    this.memoryReceipts.set(token, now + ttlMs);
  }

  private async hasReceipt(token: string): Promise<boolean> {
    if (this.redis) return (await this.redis.exists(`${RECEIPT_KEY_PREFIX}${token}`)) === 1;
    return this.memoryReceipts.has(token);
  }
}

function verifySignature(payload: string, header: string, secret: string): boolean {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (!match) return false;
  if (Math.abs(Date.now() - Number(match[1])) > SIGNATURE_TOLERANCE_MS) return false;
  const expected = createHmac('sha256', secret).update(`${match[1]}.${payload}`, 'utf8').digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}
