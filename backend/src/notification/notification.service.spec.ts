import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter } from 'events';
import { ZodError } from 'zod';
import { validateEnv } from '../config/env.config';
import { NotificationController } from './notification.controller';
import { NotificationService } from './notification.service';
import { PUSH_PAYLOAD_LIMIT_BYTES, PushPayload } from './push-payload';

validateEnv();

jest.mock('https', () => ({ ...jest.requireActual<typeof import('https')>('https') }));

const PUSH = { body: 'body', url: 'https://trustflow.xyz/gigs/gig-1', type: 'milestone' as const };

describe('NotificationService', () => {
  let service: NotificationService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [NotificationService],
    }).compile();

    service = module.get<NotificationService>(NotificationService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getPreferences', () => {
    it('should return default preferences for unknown address', async () => {
      const prefs = await service.getPreferences('GUNKNOWN');
      expect(prefs).toEqual({
        emailEnabled: true,
        pushEnabled: true,
        disputeAlerts: true,
        evidenceReminders: true,
        milestoneNotifications: true,
      });
    });
  });

  describe('updatePreferences', () => {
    it('should update email preference', async () => {
      const address = 'GTESTEMAIL';
      await service.updatePreferences(address, { emailEnabled: false });
      const prefs = await service.getPreferences(address);
      expect(prefs.emailEnabled).toBe(false);
      expect(prefs.pushEnabled).toBe(true);
    });

    it('should update multiple preferences at once', async () => {
      const address = 'GTESTMULTI';
      await service.updatePreferences(address, {
        emailEnabled: false,
        pushEnabled: false,
        disputeAlerts: false,
      });
      const prefs = await service.getPreferences(address);
      expect(prefs.emailEnabled).toBe(false);
      expect(prefs.pushEnabled).toBe(false);
      expect(prefs.disputeAlerts).toBe(false);
      expect(prefs.evidenceReminders).toBe(true);
    });

    it('should not affect other addresses', async () => {
      await service.updatePreferences('GADDR1', { emailEnabled: false });
      const prefs2 = await service.getPreferences('GADDR2');
      expect(prefs2.emailEnabled).toBe(true);
    });
  });

  describe('notifyDisputeEscalation', () => {
    it('should attempt to notify both parties', async () => {
      const result = await service.notifyDisputeEscalation({
        escrowId: 'esc-123',
        depositor: 'GDEPOSITOR',
        beneficiary: 'GBENEFICIARY',
        amountXLM: '100',
        reason: 'Test dispute',
        disputedAt: new Date().toISOString(),
      });
      expect(result).toHaveProperty('depositorNotified');
      expect(result).toHaveProperty('beneficiaryNotified');
    });
  });

  describe('notifyEvidenceRequired', () => {
    it('should return false when evidence reminders are disabled', async () => {
      const address = 'GEVIDENCEOFF';
      await service.updatePreferences(address, { evidenceReminders: false });
      const result = await service.notifyEvidenceRequired(address, {
        escrowId: 'esc-123',
        depositor: 'GDEPOSITOR',
        beneficiary: 'GBENEFICIARY',
        amountXLM: '100',
      });
      expect(result).toBe(false);
    });

    it('should attempt notification when evidence reminders are enabled', async () => {
      const address = 'GEVIDENCEON';
      await service.updatePreferences(address, { evidenceReminders: true });
      const result = await service.notifyEvidenceRequired(address, {
        escrowId: 'esc-123',
        depositor: 'GDEPOSITOR',
        beneficiary: 'GBENEFICIARY',
        amountXLM: '100',
        evidenceDeadline: new Date(Date.now() + 86400000).toISOString(),
      });
      // Without API keys configured, returns false but doesn't throw
      expect(typeof result).toBe('boolean');
    });
  });

  describe('notifyMilestoneEvent (#932)', () => {
    it('should short-circuit and return false when milestone notifications are disabled', async () => {
      const address = 'GMILESTONEOFF';
      await service.updatePreferences(address, { milestoneNotifications: false });
      const spyBuild = jest.spyOn(service as any, 'buildMilestoneEmailBody');

      const result = await service.notifyMilestoneEvent(address, {
        gigId: 'gig-1',
        gigTitle: 'Test Gig',
        creator: 'GCREATOR',
        milestoneId: 'm-1',
        status: 'completed',
      });

      expect(result).toBe(false);
      expect(spyBuild).not.toHaveBeenCalled();
    });

    it('should short-circuit and return false when all channels are disabled', async () => {
      const address = 'GNOCHANNELS';
      await service.updatePreferences(address, { emailEnabled: false, pushEnabled: false });
      const spyBuild = jest.spyOn(service as any, 'buildMilestoneEmailBody');

      const result = await service.notifyMilestoneEvent(address, {
        gigId: 'gig-2',
        gigTitle: 'Test Gig 2',
        creator: 'GCREATOR',
        milestoneId: 'm-2',
        status: 'completed',
      });

      expect(result).toBe(false);
      expect(spyBuild).not.toHaveBeenCalled();
    });
  });

  describe('email/push retry classification (#975)', () => {
    const originalResendKey = process.env.RESEND_API_KEY;
    const originalPushKey = process.env.PUSH_SERVER_KEY;

    beforeEach(() => {
      process.env.RESEND_API_KEY = 'test-resend-key';
      process.env.PUSH_SERVER_KEY = 'test-push-key';
    });

    afterEach(() => {
      if (originalResendKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = originalResendKey;
      if (originalPushKey === undefined) delete process.env.PUSH_SERVER_KEY;
      else process.env.PUSH_SERVER_KEY = originalPushKey;
    });

    it('retries a transient email timeout up to the max attempts before giving up', async () => {
      const svc = new NotificationService();
      const spy = jest
        .spyOn(svc as any, 'sendResendRequest')
        .mockRejectedValue(new Error('ETIMEDOUT: Resend API request timed out after 10000ms'));

      const result = await (svc as any).sendEmail('user@example.com', 'subject', '<p>body</p>');

      expect(result).toBe(false);
      expect(spy).toHaveBeenCalledTimes(3);
    });

    it('recovers an email send that times out once before a later attempt succeeds', async () => {
      const svc = new NotificationService();
      const spy = jest
        .spyOn(svc as any, 'sendResendRequest')
        .mockRejectedValueOnce(new Error('ETIMEDOUT: Resend API request timed out after 10000ms'))
        .mockResolvedValueOnce(undefined);

      const result = await (svc as any).sendEmail('user@example.com', 'subject', '<p>body</p>');

      expect(result).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('does not retry a permanent (4xx) email failure', async () => {
      const svc = new NotificationService();
      const spy = jest
        .spyOn(svc as any, 'sendResendRequest')
        .mockRejectedValue(new Error('HTTP 401: Resend API returned: unauthorized'));

      const result = await (svc as any).sendEmail('user@example.com', 'subject', '<p>body</p>');

      expect(result).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('retries a 5xx email failure like a transient error', async () => {
      const svc = new NotificationService();
      const spy = jest
        .spyOn(svc as any, 'sendResendRequest')
        .mockRejectedValue(new Error('HTTP 503: Resend API returned: service unavailable'));

      const result = await (svc as any).sendEmail('user@example.com', 'subject', '<p>body</p>');

      expect(result).toBe(false);
      expect(spy).toHaveBeenCalledTimes(3);
    });

    it('retries a transient push notification failure up to its max attempts', async () => {
      const svc = new NotificationService();
      const spy = jest
        .spyOn(svc as any, 'sendPushRequest')
        .mockRejectedValue(new Error('ECONNRESET'));

      const result = await (svc as any).sendPushNotification('GADDR', 'title', PUSH);

      expect(result).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('does not retry a permanent push notification failure', async () => {
      const svc = new NotificationService();
      const spy = jest
        .spyOn(svc as any, 'sendPushRequest')
        .mockRejectedValue(new Error('HTTP 400: FCM API returned: invalid token'));

      const result = await (svc as any).sendPushNotification('GADDR', 'title', PUSH);

      expect(result).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('records a dead-letter entry when a delivery ultimately fails (#931)', async () => {
      const svc = new NotificationService();
      jest
        .spyOn(svc as any, 'sendResendRequest')
        .mockRejectedValue(new Error('HTTP 404: Resend API returned: not found'));

      await (svc as any).sendEmail('user@example.com', 'subject', '<p>body</p>');

      expect(svc.getFailedDeliveries()).toEqual([
        expect.objectContaining({
          channel: 'email',
          recipient: 'user@example.com',
          subject: 'subject',
          error: 'HTTP 404: Resend API returned: not found',
        }),
      ]);
    });
  });

  describe('preference changes apply immediately (#1108)', () => {
    const milestone = {
      gigId: 'gig-1',
      gigTitle: 'Gig',
      creator: 'GCREATOR',
      milestoneId: 'm-1',
      status: 'released',
    };

    /** Minimal Redis double with the two hash commands the service uses. */
    function fakeRedis() {
      const hashes = new Map<string, Record<string, string>>();
      return {
        hgetall: jest.fn(async (key: string) => ({ ...(hashes.get(key) ?? {}) })),
        hset: jest.fn(async (key: string, fields: Record<string, string>) => {
          hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
          return 1;
        }),
      };
    }

    function withChannels(redis?: ReturnType<typeof fakeRedis>) {
      const svc = new NotificationService(redis as never);
      const email = jest.spyOn(svc as any, 'sendEmail').mockResolvedValue(true);
      const push = jest.spyOn(svc as any, 'sendPushNotification').mockResolvedValue(true);
      return { svc, email, push };
    }

    it('stops email from the very next notification after it is disabled', async () => {
      const { svc, email, push } = withChannels();
      await svc.notifyMilestoneEvent('GADDR', milestone);
      expect(email).toHaveBeenCalledTimes(1);

      await svc.updatePreferences('GADDR', { emailEnabled: false });
      await svc.notifyMilestoneEvent('GADDR', milestone);

      expect(email).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledTimes(2);
    });

    it('applies a change made through one replica to notifications sent by another', async () => {
      const redis = fakeRedis();
      const a = withChannels(redis);
      const b = withChannels(redis);
      await b.svc.notifyMilestoneEvent('GADDR', milestone); // b has now seen the old value
      expect(b.email).toHaveBeenCalledTimes(1);

      await a.svc.updatePreferences('GADDR', { emailEnabled: false });
      await b.svc.notifyMilestoneEvent('GADDR', milestone);

      expect(b.email).toHaveBeenCalledTimes(1);
    });

    it('does not push when push is disabled while the email is still being sent', async () => {
      const { svc, email, push } = withChannels();
      email.mockImplementation(async () => {
        await svc.updatePreferences('GADDR', { pushEnabled: false });
        return true;
      });

      await expect(svc.notifyMilestoneEvent('GADDR', milestone)).resolves.toBe(true);

      expect(push).not.toHaveBeenCalled();
    });

    it('writes only the changed toggles, so concurrent updates do not undo each other', async () => {
      const redis = fakeRedis();
      const { svc } = withChannels(redis);

      await Promise.all([
        svc.updatePreferences('GADDR', { emailEnabled: false }),
        svc.updatePreferences('GADDR', { disputeAlerts: false }),
      ]);

      await expect(svc.getPreferences('GADDR')).resolves.toMatchObject({
        emailEnabled: false,
        disputeAlerts: false,
        pushEnabled: true,
      });
    });

    it('keeps the last known opt-out when a Redis lookup fails', async () => {
      const redis = fakeRedis();
      const { svc } = withChannels(redis);
      await svc.updatePreferences('GADDR', { emailEnabled: false });
      redis.hgetall.mockRejectedValueOnce(new Error('redis down'));

      await expect(svc.getPreferences('GADDR')).resolves.toMatchObject({ emailEnabled: false });
    });

    it('fails the update when it cannot be stored', async () => {
      const redis = fakeRedis();
      const { svc } = withChannels(redis);
      redis.hset.mockRejectedValueOnce(new Error('redis down'));

      await expect(svc.updatePreferences('GADDR', { emailEnabled: false })).rejects.toThrow(
        'redis down',
      );
    });

    it('rejects non-boolean toggles at the endpoint', () => {
      const { svc } = withChannels();
      const controller = new NotificationController(svc);
      expect(() =>
        controller.updatePreferences('GADDR', { emailEnabled: 'false' } as never),
      ).toThrow(ZodError);
    });
  });

  describe('oversized push payloads (#1107)', () => {
    const originalPushKey = process.env.PUSH_SERVER_KEY;
    let svc: NotificationService;
    let send: jest.SpyInstance;

    beforeEach(() => {
      process.env.PUSH_SERVER_KEY = 'test-push-key';
      svc = new NotificationService();
      send = jest.spyOn(svc as any, 'sendPushRequest').mockResolvedValue(undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      if (originalPushKey === undefined) delete process.env.PUSH_SERVER_KEY;
      else process.env.PUSH_SERVER_KEY = originalPushKey;
    });

    const notify = (message: string) =>
      svc.notifyMilestoneEvent('GADDR', {
        gigId: 'gig-1',
        gigTitle: 'Landing page',
        creator: 'GCREATOR',
        milestoneId: 'm-1',
        status: 'released',
        message,
      });
    const sent = (call = 0) => send.mock.calls[call][0] as PushPayload;
    const size = (payload: PushPayload) => Buffer.byteLength(JSON.stringify(payload));

    it('sends a short message whole, as plain text', async () => {
      await expect(notify('Nice work!')).resolves.toBe(true);
      expect(sent().notification.body).toBe('Milestone m-1: released. Nice work!');
    });

    it('truncates a very long message to the limit and links to the full details', async () => {
      await expect(notify('long release note '.repeat(1000))).resolves.toBe(true);

      expect(size(sent())).toBeLessThanOrEqual(PUSH_PAYLOAD_LIMIT_BYTES);
      expect(sent().notification.body).toMatch(/^Milestone m-1: released\. long release note/);
      expect(sent().notification.body).toMatch(/view full details\.$/);
      expect(sent().notification.click_action).toMatch(/\/gigs\/gig-1$/);
      expect(sent().data.url).toBe(sent().notification.click_action);
    });

    it('retries shortened when the provider still says the payload is too large', async () => {
      send.mockRejectedValueOnce(new Error('FCM API rejected the message: MessageTooBig'));

      await expect(notify('x'.repeat(5000))).resolves.toBe(true);

      expect(send).toHaveBeenCalledTimes(2);
      expect(size(sent(1))).toBeLessThanOrEqual(PUSH_PAYLOAD_LIMIT_BYTES / 2);
      expect(svc.getFailedDeliveries()).toEqual([]);
    });

    it('records the failure when even the shortened payload is rejected', async () => {
      send.mockRejectedValue(new Error('HTTP 413: FCM API returned: payload too large'));

      await expect(notify('x'.repeat(5000))).resolves.toBe(false);

      expect(send).toHaveBeenCalledTimes(2);
      expect(svc.getFailedDeliveries()).toEqual([expect.objectContaining({ channel: 'push' })]);
    });

    it.each([
      ['a topic error', '{"error":"MessageTooBig"}'],
      ['a token error', '{"failure":1,"results":[{"error":"MessageTooBig"}]}'],
    ])('treats %s in a 200 response as a failure', async (_name, body) => {
      send.mockRestore();
      jest.spyOn(jest.requireMock<typeof import('https')>('https'), 'request').mockImplementation(((
        _options: unknown,
        onResponse: any,
      ) => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200 });
        return Object.assign(new EventEmitter(), {
          setTimeout: jest.fn(),
          write: jest.fn(),
          end: () => {
            onResponse(res);
            res.emit('data', body);
            res.emit('end');
          },
        });
      }) as never);

      await expect((svc as any).sendPushRequest({})).rejects.toThrow('MessageTooBig');
    });
  });

  describe('daily digest (#1102)', () => {
    const event = (milestoneId: string) => ({
      gigId: 'gig-1',
      gigTitle: 'Logo design',
      creator: 'GCREATOR',
      milestoneId,
      status: 'released',
    });

    it('excludes events that already had a real-time notification delivered', async () => {
      jest.spyOn(service as any, 'sendEmail').mockResolvedValue(true);
      jest.spyOn(service as any, 'sendPushNotification').mockResolvedValue(false);

      await service.notifyMilestoneEvent('GUSER', event('m-realtime'));
      service.recordMilestoneEvent('GUSER', event('m-digest-only'));

      const digest = service.buildDailyDigest('GUSER');
      expect(digest.events.map(e => e.data.milestoneId)).toEqual(['m-digest-only']);
      expect(digest.alreadyNotifiedCount).toBe(1);
    });

    it('keeps an event in the digest when the real-time send did not reach the recipient', async () => {
      jest.spyOn(service as any, 'sendEmail').mockResolvedValue(false);
      jest.spyOn(service as any, 'sendPushNotification').mockResolvedValue(false);

      await service.notifyMilestoneEvent('GUSER', event('m-failed'));

      const digest = service.buildDailyDigest('GUSER');
      expect(digest.events.map(e => e.data.milestoneId)).toEqual(['m-failed']);
      expect(digest.alreadyNotifiedCount).toBe(0);
    });

    it('keeps an event in the digest when the recipient opted out of real-time milestone alerts', async () => {
      await service.updatePreferences('GUSER', { milestoneNotifications: false });

      await service.notifyMilestoneEvent('GUSER', event('m-opted-out'));

      expect(service.buildDailyDigest('GUSER').events).toHaveLength(1);
    });

    it('only covers events from the requested UTC day', () => {
      service.recordMilestoneEvent('GUSER', event('m-yesterday'), new Date('2026-01-01T23:00:00Z'));
      service.recordMilestoneEvent('GUSER', event('m-today'), new Date('2026-01-02T01:00:00Z'));

      const digest = service.buildDailyDigest('GUSER', new Date('2026-01-02T12:00:00Z'));
      expect(digest.date).toBe('2026-01-02');
      expect(digest.events.map(e => e.data.milestoneId)).toEqual(['m-today']);
    });

    it('does not send a digest when every event was already notified in real time', async () => {
      const sendEmail = jest.spyOn(service as any, 'sendEmail').mockResolvedValue(true);
      jest.spyOn(service as any, 'sendPushNotification').mockResolvedValue(true);

      await service.notifyMilestoneEvent('GUSER', event('m-1'));
      sendEmail.mockClear();

      await expect(service.sendDailyDigest('GUSER')).resolves.toBe(false);
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('sends a digest listing only the un-notified events', async () => {
      const sendEmail = jest.spyOn(service as any, 'sendEmail').mockResolvedValue(true);
      service.recordMilestoneEvent('GUSER', event('m-new'));

      await expect(service.sendDailyDigest('GUSER')).resolves.toBe(true);
      const body = sendEmail.mock.calls[0][2] as string;
      expect(body).toContain('m-new');
    });

    it('does not send a digest once email has been disabled', async () => {
      const sendEmail = jest.spyOn(service as any, 'sendEmail').mockResolvedValue(true);
      service.recordMilestoneEvent('GUSER', event('m-new'));
      await service.updatePreferences('GUSER', { emailEnabled: false });

      await expect(service.sendDailyDigest('GUSER')).resolves.toBe(false);
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('marks an event notified when only the email got through before push was disabled', async () => {
      jest.spyOn(service as any, 'sendEmail').mockImplementation(async () => {
        await service.updatePreferences('GUSER', { pushEnabled: false });
        return true;
      });
      const push = jest.spyOn(service as any, 'sendPushNotification').mockResolvedValue(true);

      await service.notifyMilestoneEvent('GUSER', event('m-email-only'));

      expect(push).not.toHaveBeenCalled();
      expect(service.buildDailyDigest('GUSER').alreadyNotifiedCount).toBe(1);
    });
  });
});
