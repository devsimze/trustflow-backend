import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import * as https from 'https';
import { Redis } from 'ioredis';
import { REDIS_CLIENT } from '../common/redis/redis.module';
import { withRetry, isRetryable } from '../webhook/retry.helper';
import { config } from '../config/env.config';
import {
  fitPushPayload,
  isPayloadTooLarge,
  PUSH_PAYLOAD_LIMIT_BYTES,
  PushPayload,
} from './push-payload';

/** Redis hash of the preferences a wallet has changed: `notifications:preferences:<address>`. */
export const PREFERENCES_KEY_PREFIX = 'notifications:preferences:';

const DEFAULT_PREFERENCES = {
  emailEnabled: true,
  pushEnabled: true,
  disputeAlerts: true,
  evidenceReminders: true,
  milestoneNotifications: true,
};

export interface NotificationPreference {
  emailEnabled: boolean;
  pushEnabled: boolean;
  disputeAlerts: boolean;
  evidenceReminders: boolean;
  milestoneNotifications?: boolean;
}

export interface MilestoneNotificationData {
  gigId: string;
  gigTitle: string;
  creator: string;
  milestoneId: string;
  status: string;
  amountXLM?: string;
  message?: string;
}

/** A milestone event recorded for the daily digest (#1102). */
export interface MilestoneDigestEntry {
  data: MilestoneNotificationData;
  occurredAt: string;
  /** True once a real-time (email/push) notification was actually delivered for this event. */
  realtimeNotified: boolean;
}

/** One recipient's daily summary (#1102). */
export interface MilestoneDailyDigest {
  address: string;
  /** UTC calendar day the digest covers, `YYYY-MM-DD`. */
  date: string;
  /** Events that day the recipient has *not* already been told about in real time. */
  events: MilestoneDigestEntry[];
  /** How many of that day's events were left out because a real-time notification already went out. */
  alreadyNotifiedCount: number;
}

export interface FailedNotificationDelivery {
  channel: 'email' | 'push';
  recipient: string;
  subject: string;
  error: string;
  failedAt: string;
}

export interface DisputeNotificationData {
  escrowId: string;
  depositor: string;
  beneficiary: string;
  amountXLM: string;
  reason?: string;
  disputedAt?: string;
  evidenceDeadline?: string;
}

interface PushContent {
  /** Plain text; push clients do not render HTML. */
  body: string;
  /** In-app page with the full details. */
  url: string;
  type: 'dispute' | 'milestone' | 'security';
}

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);
  private readonly resendApiKey: string;
  private readonly resendApiUrl: string;
  private readonly pushServerKey: string;
  private readonly pushApiUrl: string;

  /** Holds preferences when Redis is not configured, and the last known ones if it fails. */
  private readonly preferences = new Map<string, NotificationPreference>();

  /** Dead-letter record of deliveries that failed after retries (#931), newest last. */
  private readonly failedDeliveries: FailedNotificationDelivery[] = [];
  private static readonly MAX_FAILED_DELIVERIES = 1000;

  /** Per-recipient milestone events feeding the daily digest (#1102), oldest first. */
  private readonly milestoneEventLog = new Map<string, MilestoneDigestEntry[]>();
  private static readonly MAX_DIGEST_ENTRIES_PER_ADDRESS = 500;

  constructor(@Optional() @Inject(REDIS_CLIENT) private readonly redis: Redis | null = null) {
    this.resendApiKey = process.env.RESEND_API_KEY || '';
    this.resendApiUrl = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
    this.pushServerKey = process.env.PUSH_SERVER_KEY || '';
    this.pushApiUrl = process.env.PUSH_API_URL || 'https://fcm.googleapis.com/fcm/send';
  }

  /**
   * Get notification preferences for a user address.
   *
   * Always read from the shared store, never from a cache, so a change made through any
   * replica applies to the very next notification (#1108).
   */
  async getPreferences(address: string): Promise<NotificationPreference> {
    if (this.redis) {
      try {
        const stored = await this.redis.hgetall(`${PREFERENCES_KEY_PREFIX}${address}`);
        const preferences: NotificationPreference = { ...DEFAULT_PREFERENCES };
        for (const key of Object.keys(DEFAULT_PREFERENCES) as (keyof NotificationPreference)[]) {
          if (stored[key] !== undefined) preferences[key] = stored[key] === '1';
        }
        this.preferences.set(address, preferences);
        return { ...preferences };
      } catch (error) {
        this.logger.warn(
          `Redis preference lookup failed, using last known preferences: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return { ...(this.preferences.get(address) ?? DEFAULT_PREFERENCES) };
  }

  /**
   * Update notification preferences for a user address.
   *
   * A failed Redis write is thrown rather than kept in memory: other replicas would go on
   * using a channel the user was told is off.
   */
  async updatePreferences(
    address: string,
    updates: Partial<NotificationPreference>,
  ): Promise<NotificationPreference> {
    const changed = Object.entries(updates).filter(([, value]) => value !== undefined);

    if (this.redis && changed.length > 0) {
      // Only the changed fields, so concurrent updates to different toggles both survive.
      await this.redis.hset(
        `${PREFERENCES_KEY_PREFIX}${address}`,
        Object.fromEntries(changed.map(([key, value]) => [key, value ? '1' : '0'])),
      );
    }
    const current = this.preferences.get(address) ?? DEFAULT_PREFERENCES;
    this.preferences.set(address, { ...current, ...Object.fromEntries(changed) });

    this.logger.log(`Updated notification preferences for ${address}`);
    return this.getPreferences(address);
  }

  /**
   * Send dispute notification to both depositor and beneficiary
   */
  async notifyDisputeEscalation(data: DisputeNotificationData): Promise<{
    depositorNotified: boolean;
    beneficiaryNotified: boolean;
  }> {
    const results = await Promise.allSettled([
      this.notifyParty(data.depositor, data, 'depositor'),
      this.notifyParty(data.beneficiary, data, 'beneficiary'),
    ]);

    const depositorNotified =
      results[0].status === 'fulfilled' ? results[0].value : false;
    const beneficiaryNotified =
      results[1].status === 'fulfilled' ? results[1].value : false;

    this.logger.log(
      `Dispute escalation notifications for escrow ${data.escrowId}: ` +
        `depositor=${depositorNotified}, beneficiary=${beneficiaryNotified}`,
    );

    return { depositorNotified, beneficiaryNotified };
  }

  /**
   * Send evidence required notification with urgent deadline warning
   */
  async notifyEvidenceRequired(
    address: string,
    data: DisputeNotificationData,
  ): Promise<boolean> {
    const prefs = await this.getPreferences(address);
    // Short-circuit before expensive body rendering if opted out (#932)
    if (!prefs.evidenceReminders || (!prefs.emailEnabled && !prefs.pushEnabled)) {
      this.logger.debug(`Evidence reminders or channels disabled for ${address}; skipping template rendering`);
      return false;
    }

    const subject = `URGENT: Evidence Required for Dispute ${data.escrowId}`;
    const body = this.buildEvidenceEmailBody(data, address === data.depositor ? 'depositor' : 'beneficiary');

    return this.deliver(address, 'evidenceReminders', prefs, subject, body, {
      body:
        `Evidence is required for the dispute on escrow ${data.escrowId}` +
        `${data.evidenceDeadline ? ` by ${data.evidenceDeadline}` : ''}. ` +
        'Missing the deadline results in default forfeiture.',
      url: this.appUrl('disputes', data.escrowId, 'evidence'),
      type: 'dispute',
    });
  }

  /**
   * Notify a single party about a dispute event
   */
  private async notifyParty(
    address: string,
    data: DisputeNotificationData,
    role: 'depositor' | 'beneficiary',
  ): Promise<boolean> {
    const prefs = await this.getPreferences(address);
    // Short-circuit before expensive body rendering if opted out (#932)
    if (!prefs.disputeAlerts || (!prefs.emailEnabled && !prefs.pushEnabled)) {
      this.logger.debug(`Dispute alerts or channels disabled for ${address}; skipping template rendering`);
      return false;
    }

    const subject = `Dispute Escalated: Escrow ${data.escrowId}`;
    const body = this.buildDisputeEmailBody(data, role);

    return this.deliver(address, 'disputeAlerts', prefs, subject, body, {
      body:
        `A dispute was raised on escrow ${data.escrowId} (${data.amountXLM} XLM).` +
        `${data.reason ? ` Reason: ${data.reason}` : ''}`,
      url: this.appUrl('disputes', data.escrowId),
      type: 'dispute',
    });
  }

  private appUrl(...path: string[]): string {
    const base = (process.env.FRONTEND_URL || 'https://trustflow.xyz').replace(/\/+$/, '');
    return [base, ...path.map(encodeURIComponent)].join('/');
  }

  /**
   * Send over each enabled channel. Email retries can take seconds, so preferences are read
   * again before the push: an opt-out made meanwhile must still stop it (#1108).
   */
  private async deliver(
    address: string,
    category: 'disputeAlerts' | 'evidenceReminders' | 'milestoneNotifications',
    prefs: NotificationPreference,
    subject: string,
    html: string,
    push: PushContent,
  ): Promise<boolean> {
    let notified = false;
    let current = prefs;
    if (prefs.emailEnabled) {
      notified = await this.sendEmail(address, subject, html);
      current = await this.getPreferences(address);
    }
    if (current[category] && current.pushEnabled) {
      notified = (await this.sendPushNotification(address, subject, push)) || notified;
    }
    return notified;
  }

  /**
   * Send email via Resend API
   */
  private async sendEmail(to: string, subject: string, htmlBody: string): Promise<boolean> {
    if (!this.resendApiKey) {
      this.logger.warn('Resend API key not configured. Skipping email.');
      return false;
    }

    try {
      await withRetry(
        () =>
          this.sendResendRequest({
            from: process.env.EMAIL_FROM || 'noreply@trustflow.xyz',
            to,
            subject,
            html: htmlBody,
          }),
        3,
        500,
        isRetryable,
      );
      this.logger.log(`Email sent to ${to}: ${subject}`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to send email to ${to}: ${error instanceof Error ? error.message : String(error)}`);
      this.recordFailedDelivery('email', to, subject, error);
      return false;
    }
  }

  /**
   * Send browser push notification via FCM
   */
  private async sendPushNotification(
    address: string,
    title: string,
    content: PushContent,
  ): Promise<boolean> {
    if (!this.pushServerKey) {
      this.logger.warn('Push server key not configured. Skipping push notification.');
      return false;
    }

    const payload: PushPayload = {
      to: `/topics/user_${address}`,
      notification: {
        title,
        body: content.body,
        icon: '/icon-192x192.png',
        click_action: content.url,
      },
      data: {
        type: content.type,
        url: content.url,
        timestamp: new Date().toISOString(),
      },
    };
    const send = (limitBytes: number) =>
      withRetry(
        () => this.sendPushRequest(fitPushPayload(payload, limitBytes)),
        2,
        300,
        isRetryable,
      );

    try {
      try {
        await send(PUSH_PAYLOAD_LIMIT_BYTES);
      } catch (error) {
        if (!isPayloadTooLarge(error)) throw error;
        // The provider's limit is lower than the one we know about. A shorter push still beats
        // none at all (#1107).
        this.logger.warn(`Push payload for ${address} rejected as too large; retrying shortened`);
        await send(PUSH_PAYLOAD_LIMIT_BYTES / 2);
      }
      this.logger.log(`Push notification sent to ${address}: ${title}`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to send push notification to ${address}: ${error instanceof Error ? error.message : String(error)}`);
      this.recordFailedDelivery('push', address, title, error);
      return false;
    }
  }

  /** Returns notifications whose delivery failed after retries (#931). */
  getFailedDeliveries(): FailedNotificationDelivery[] {
    return [...this.failedDeliveries];
  }

  private recordFailedDelivery(
    channel: FailedNotificationDelivery['channel'],
    recipient: string,
    subject: string,
    error: unknown,
  ): void {
    const entry: FailedNotificationDelivery = {
      channel,
      recipient,
      subject,
      error: error instanceof Error ? error.message : String(error),
      failedAt: new Date().toISOString(),
    };
    this.failedDeliveries.push(entry);
    if (this.failedDeliveries.length > NotificationService.MAX_FAILED_DELIVERIES) {
      this.failedDeliveries.shift();
    }
    this.logger.warn(`Notification dead-lettered: ${JSON.stringify(entry)}`);
  }

  /**
   * Alerts a wallet that a rotated refresh token was replayed (#1035) — the signal that a
   * refresh token may have been stolen. Security alerts of this kind are sent regardless of
   * notification preferences: a wallet that opted out of ordinary emails/push should still
   * learn that its session may be compromised.
   */
  async notifyRefreshTokenReuseDetected(address: string): Promise<boolean> {
    const subject = 'Security alert: suspicious activity on your TrustFlow session';
    const body = this.buildTokenReuseEmailBody(address);

    const emailSent = await this.sendEmail(address, subject, body);
    const pushSent = await this.sendPushNotification(address, subject, {
      body:
        'An already-used session token for your wallet was presented again, so every device ' +
        "using that session was signed out. If this wasn't you, review your recent activity.",
      url: this.appUrl(),
      type: 'security',
    });
    return emailSent || pushSent;
  }

  /**
   * Alerts a wallet that it was granted admin privileges (#1031), so the owner isn't left to
   * discover a privilege change by chance. Sent regardless of notification preferences, like
   * other security-sensitive alerts in this file — opting out of ordinary emails/push should
   * not also silence being told about new account-level privileges.
   */
  async notifyAdminRoleGranted(address: string): Promise<boolean> {
    const subject = 'Your TrustFlow wallet was granted admin privileges';
    const body = this.buildAdminRoleGrantedEmailBody(address);

    const emailSent = await this.sendEmail(address, subject, body);
    const pushSent = await this.sendPushNotification(address, subject, {
      body:
        'Your wallet was granted TrustFlow admin access. If you did not expect this, ' +
        'contact an existing admin immediately.',
      url: this.appUrl(),
      type: 'security',
    });
    return emailSent || pushSent;
  }

  /**
   * Dispatch a milestone event notification, short-circuiting before payload
   * construction if the recipient opted out of milestone notifications (#932).
   */
  async notifyMilestoneEvent(
    address: string,
    data: MilestoneNotificationData,
  ): Promise<boolean> {
    const prefs = await this.getPreferences(address);
    // Every milestone event goes into the digest log; whether it is later listed in the
    // digest depends on whether the real-time send below actually reached the recipient (#1102).
    const entry = this.recordMilestoneEvent(address, data);

    // Short-circuit first before building templates (#932)
    if (!prefs.milestoneNotifications || (!prefs.emailEnabled && !prefs.pushEnabled)) {
      this.logger.debug(`Milestone notifications or channels disabled for ${address}; skipping template rendering`);
      return false;
    }

    const subject = `Milestone Update: ${data.gigTitle}`;
    const body = this.buildMilestoneEmailBody(data);

    const notified = await this.deliver(address, 'milestoneNotifications', prefs, subject, body, {
      body: `Milestone ${data.milestoneId}: ${data.status}${data.message ? `. ${data.message}` : ''}`,
      url: this.appUrl('gigs', data.gigId),
      type: 'milestone',
    });
    entry.realtimeNotified = notified;
    return notified;
  }

  /**
   * Records a milestone event for `address`'s daily digest without sending anything in real
   * time (#1102). `notifyMilestoneEvent` calls this itself; call it directly for events that
   * are digest-only.
   */
  recordMilestoneEvent(
    address: string,
    data: MilestoneNotificationData,
    occurredAt: Date = new Date(),
  ): MilestoneDigestEntry {
    const entry: MilestoneDigestEntry = {
      data,
      occurredAt: occurredAt.toISOString(),
      realtimeNotified: false,
    };
    const log = this.milestoneEventLog.get(address) ?? [];
    log.push(entry);
    if (log.length > NotificationService.MAX_DIGEST_ENTRIES_PER_ADDRESS) log.shift();
    this.milestoneEventLog.set(address, log);
    return entry;
  }

  /**
   * Builds `address`'s daily digest for the UTC day containing `day` (#1102). Events that
   * already had a real-time notification delivered are excluded — the recipient has already
   * seen them — and only counted in `alreadyNotifiedCount`, so the digest summarises what's
   * genuinely new instead of repeating instant alerts.
   */
  buildDailyDigest(address: string, day: Date = new Date()): MilestoneDailyDigest {
    const date = day.toISOString().slice(0, 10);
    const sameDay = (this.milestoneEventLog.get(address) ?? []).filter(
      e => e.occurredAt.slice(0, 10) === date,
    );
    const events = sameDay.filter(e => !e.realtimeNotified);
    return {
      address,
      date,
      events,
      alreadyNotifiedCount: sameDay.length - events.length,
    };
  }

  /**
   * Emails `address` its daily digest (#1102). Skipped when there's nothing new to report,
   * including the case where every event that day was already notified in real time.
   */
  async sendDailyDigest(address: string, day: Date = new Date()): Promise<boolean> {
    const prefs = await this.getPreferences(address);
    if (!prefs.emailEnabled) return false;

    const digest = this.buildDailyDigest(address, day);
    if (digest.events.length === 0) {
      this.logger.debug(
        `No un-notified milestone events for ${address} on ${digest.date}; skipping digest`,
      );
      return false;
    }
    return this.sendEmail(
      address,
      `Your TrustFlow daily summary for ${digest.date}`,
      this.buildDigestEmailBody(digest),
    );
  }

  private buildDigestEmailBody(digest: MilestoneDailyDigest): string {
    const rows = digest.events
      .map(
        e => `    <tr><td style="padding: 8px; border: 1px solid #ddd;">${e.data.gigTitle}</td>
        <td style="padding: 8px; border: 1px solid #ddd;">${e.data.milestoneId}</td>
        <td style="padding: 8px; border: 1px solid #ddd;">${e.data.status}</td></tr>`,
      )
      .join('\n');
    return `
<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #27ae60;">Daily Summary — ${digest.date}</h2>
  <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
${rows}
  </table>
  ${
    digest.alreadyNotifiedCount > 0
      ? `<p>${digest.alreadyNotifiedCount} other update(s) today were already sent to you in real time.</p>`
      : ''
  }
</body>
</html>`;
  }

  /**
   * Build HTML email body for milestone updates
   */
  private buildMilestoneEmailBody(data: MilestoneNotificationData): string {
    return `
<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #27ae60;">Milestone Update</h2>
  <p>Hello,</p>
  <p>There is an update on your gig milestone:</p>
  <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Gig</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.gigTitle}</td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Milestone ID</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.milestoneId}</td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Status</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.status}</td></tr>
  </table>
  ${data.message ? `<p>${data.message}</p>` : ''}
</body>
</html>`;
  }

  /**
   * Build HTML email body for refresh-token reuse (possible theft) alerts
   */
  private buildTokenReuseEmailBody(address: string): string {
    return `
<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #e74c3c;">Suspicious Activity Detected</h2>
  <p>Hello,</p>
  <p>
    We detected that an already-used session token for wallet
    <strong>${address}</strong> was presented again. This can happen if a session token was
    copied or stolen, so as a precaution we have signed out every device using that session.
  </p>
  <p style="color: #e74c3c; font-weight: bold;">
    If this wasn't you, we recommend reviewing recent activity on your account.
  </p>
  <p>If this was simply a glitch on your end (e.g. a retried request), you can safely sign in again.</p>
</body>
</html>`;
  }

  /**
   * Build HTML email body for an admin role grant
   */
  private buildAdminRoleGrantedEmailBody(address: string): string {
    return `
<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #e67e22;">Admin Privileges Granted</h2>
  <p>Hello,</p>
  <p>
    Wallet <strong>${address}</strong> was just granted admin access to TrustFlow's protocol
    dashboard and admin-only endpoints.
  </p>
  <p style="color: #e74c3c; font-weight: bold;">
    If you did not expect this, contact an existing admin immediately — admin access can be
    revoked at runtime via POST /admin/addresses/revoke without waiting for a redeploy.
  </p>
</body>
</html>`;
  }

  /**
   * Build HTML email body for dispute escalation
   */
  private buildDisputeEmailBody(
    data: DisputeNotificationData,
    role: 'depositor' | 'beneficiary',
  ): string {
    const roleLabel = role === 'depositor' ? 'Depositor' : 'Beneficiary';
    return `
<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #e74c3c;">Dispute Escalated</h2>
  <p>Hello ${roleLabel},</p>
  <p>A dispute has been raised for the following escrow:</p>
  <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Escrow ID</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.escrowId}</td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Amount</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.amountXLM} XLM</td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Depositor</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.depositor}</td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Beneficiary</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.beneficiary}</td></tr>
    ${data.reason ? `<tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Reason</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.reason}</td></tr>` : ''}
  </table>
  <p style="color: #e74c3c; font-weight: bold;">Action may be required to prevent default forfeiture.</p>
  <p><a href="${process.env.FRONTEND_URL || 'https://trustflow.xyz'}/disputes/${data.escrowId}"
        style="background: #3498db; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px;">
    View Dispute
  </a></p>
</body>
</html>`;
  }

  /**
   * Build HTML email body for evidence required
   */
  private buildEvidenceEmailBody(
    data: DisputeNotificationData,
    role: 'depositor' | 'beneficiary',
  ): string {
    const roleLabel = role === 'depositor' ? 'Depositor' : 'Beneficiary';
    return `
<!DOCTYPE html>
<html>
<body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #e67e22;">Evidence Required — Deadline Approaching</h2>
  <p>Hello ${roleLabel},</p>
  <p>Evidence submission is required for the following disputed escrow:</p>
  <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Escrow ID</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.escrowId}</td></tr>
    <tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Amount</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd;">${data.amountXLM} XLM</td></tr>
    ${data.evidenceDeadline ? `<tr><td style="padding: 8px; border: 1px solid #ddd;"><strong>Evidence Deadline</strong></td>
        <td style="padding: 8px; border: 1px solid #ddd; color: #e74c3c; font-weight: bold;">${data.evidenceDeadline}</td></tr>` : ''}
  </table>
  <p style="color: #e74c3c; font-weight: bold;">
    Failure to submit evidence by the deadline will result in default forfeiture.
  </p>
  <p><a href="${process.env.FRONTEND_URL || 'https://trustflow.xyz'}/disputes/${data.escrowId}/evidence"
        style="background: #e67e22; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px;">
    Submit Evidence
  </a></p>
</body>
</html>`;
  }

  /**
   * Send request to Resend API
   */
  private sendResendRequest(payload: {
    from: string;
    to: string;
    subject: string;
    html: string;
  }): Promise<void> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(payload);
      const url = new URL(this.resendApiUrl);

      const options = {
        hostname: url.hostname,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.resendApiKey}`,
          'Content-Length': Buffer.byteLength(body),
        },
      };

      const req = https.request(options, res => {
        let data = '';
        res.on('data', chunk => (data += chunk));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            // "HTTP ddd" so `isRetryable` (retry.helper.ts) can extract the status code and
            // classify 5xx/429 as retryable, matching the webhook delivery path (#975).
            reject(new Error(`HTTP ${res.statusCode}: Resend API returned: ${data}`));
          }
        });
      });

      req.setTimeout(config.NOTIFICATION_TIMEOUT_MS, () => {
        req.destroy(
          new Error(`ETIMEDOUT: Resend API request timed out after ${config.NOTIFICATION_TIMEOUT_MS}ms`),
        );
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  /**
   * Send request to FCM push notification API
   */
  private sendPushRequest(payload: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(payload);
      const url = new URL(this.pushApiUrl);

      const options = {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `key=${this.pushServerKey}`,
          'Content-Length': Buffer.byteLength(body),
        },
      };

      const req = https.request(options, res => {
        let data = '';
        res.on('data', chunk => (data += chunk));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            // FCM reports some rejections, including MessageTooBig, in a 200 response (#1107).
            const fcmError = fcmErrorIn(data);
            if (fcmError) reject(new Error(`FCM API rejected the message: ${fcmError}`));
            else resolve();
          } else {
            reject(new Error(`HTTP ${res.statusCode}: FCM API returned: ${data}`));
          }
        });
      });

      req.setTimeout(config.NOTIFICATION_TIMEOUT_MS, () => {
        req.destroy(
          new Error(`ETIMEDOUT: FCM API request timed out after ${config.NOTIFICATION_TIMEOUT_MS}ms`),
        );
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }
}

/** The error in a 2xx FCM response: `{ error }` for topics, `{ results: [{ error }] }` for tokens. */
function fcmErrorIn(responseBody: string): string | undefined {
  try {
    const parsed = JSON.parse(responseBody) as {
      error?: unknown;
      results?: { error?: unknown }[];
    } | null;
    const error = parsed?.error ?? parsed?.results?.find(result => result.error)?.error;
    return typeof error === 'string' ? error : undefined;
  } catch {
    return undefined; // not JSON, so nothing to learn from it
  }
}
