import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SanitizedLogger } from '../common/logging/sanitized-logger';
import { AlertStateTracker } from '../common/alerting/alert-state-tracker';
import {
  AlertPriority,
  BusinessHours,
  parseDays,
  parseHoursRange,
  parsePriorityOverrides,
  routeAlert,
} from '../common/alerting/alert-routing';
import { HealthService } from '../monitoring/health.service';
import { WebhookService } from './webhook.service';
import { config } from '../config/env.config';

/**
 * Polls dependency health on an interval and alerts on state transitions only
 * (healthy→unhealthy, unhealthy→healthy), with an infrequent reminder while a dependency
 * stays down — fixes #890, where the same condition (e.g. "Redis down") re-fired a fresh
 * alert on every poll instead of once per transition.
 *
 * Interval is configurable via `HEALTH_ALERT_INTERVAL_MS`; set to 0 to disable.
 *
 * Each alert carries the check's priority tier and an `urgency` that depends on the time it
 * fires (#1106): a P3 check such as `memory` never pages, and a P2 check only pages during
 * business hours, so a minor breach at 3am no longer pages like an outage does.
 */
/** Priority tier per health check; a check not listed here is P3. */
export const DEFAULT_CHECK_PRIORITIES: Readonly<Record<string, AlertPriority>> = {
  stellar: 'P1',
  database: 'P1',
  redis: 'P1',
  draining: 'P1',
  eventIngestion: 'P2',
  stellarProtocol: 'P2',
};

@Injectable()
export class HealthAlertMonitorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new SanitizedLogger(HealthAlertMonitorService.name);
  private readonly tracker = new AlertStateTracker(config.HEALTH_ALERT_REMINDER_MS);
  private readonly businessHours: BusinessHours = {
    ...parseHoursRange(config.ALERT_BUSINESS_HOURS),
    days: parseDays(config.ALERT_BUSINESS_DAYS),
    timeZone: config.ALERT_TIMEZONE,
  };
  private readonly priorities: Record<string, AlertPriority> = {
    ...DEFAULT_CHECK_PRIORITIES,
    ...parsePriorityOverrides(config.ALERT_CHECK_PRIORITIES),
  };
  private timer?: NodeJS.Timeout;
  private polling = false;

  constructor(
    private readonly health: HealthService,
    private readonly webhook: WebhookService,
  ) {}

  onModuleInit(): void {
    const intervalMs = config.HEALTH_ALERT_INTERVAL_MS;
    if (intervalMs <= 0) {
      this.logger.log('Health-alert monitor disabled (HEALTH_ALERT_INTERVAL_MS <= 0)');
      return;
    }

    this.timer = setInterval(() => {
      this.tick().catch(error => this.logger.error('Health-alert tick failed', error));
    }, intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.polling) return; // previous tick still in flight; skip rather than overlap
    this.polling = true;
    try {
      await this.runOnce();
    } finally {
      this.polling = false;
    }
  }

  /** Exposed so it can also be triggered directly (e.g. from tests). */
  async runOnce(): Promise<void> {
    const { checks } = await this.health.check();
    const now = Date.now();

    for (const [name, healthy] of Object.entries(checks)) {
      const decision = this.tracker.evaluate(name, !healthy, now);
      if (decision === 'none') continue;
      await this.notify(name, decision, now);
    }
  }

  private async notify(
    check: string,
    decision: 'fired' | 'reminder' | 'recovered',
    now: number,
  ): Promise<void> {
    const route = routeAlert(this.priorities[check] ?? 'P3', new Date(now), this.businessHours);
    const message =
      decision === 'recovered'
        ? `Dependency recovered: ${check} is healthy again`
        : `Dependency unhealthy: ${check} is down${decision === 'reminder' ? ' (still down)' : ''}`;

    this.logger.warn(`${message} [${route.priority}, urgency ${route.urgency}]`);

    try {
      await this.webhook.dispatch('health.dependency_alert', {
        check,
        decision,
        message,
        // Subscribers page on `urgency: 'high'` only and send `low` to a non-paging channel.
        priority: route.priority,
        urgency: route.urgency,
        businessHours: route.businessHours,
        timestamp: new Date(now).toISOString(),
      });
    } catch (error) {
      this.logger.error(
        `Failed to dispatch health alert for ${check}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
