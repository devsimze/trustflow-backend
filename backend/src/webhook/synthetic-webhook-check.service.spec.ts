import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { EventEmitter } from 'events';
import { AddressInfo } from 'net';
import request from 'supertest';
import { REDIS_CLIENT } from '../common/redis/redis.module';
import { resetEnvConfig, validateEnv } from '../config/env.config';
import { MetricsService } from '../monitoring/metrics.service';
import { OutboxEventDispatcher } from '../outbox/outbox-event-dispatcher.service';
import { OutboxPublisherService } from '../outbox/outbox-publisher.service';
import { OutboxRelayService } from '../outbox/outbox-relay.service';
import { OutboxService } from '../outbox/outbox.service';
import { SyntheticWebhookCheckService } from './synthetic-webhook-check.service';
import { SyntheticWebhookController } from './synthetic-webhook.controller';
import {
  computeWebhookSignature,
  SYNTHETIC_WEBHOOK_EVENT,
  WebhookService,
} from './webhook.service';

jest.mock('http', () => ({ ...jest.requireActual<typeof import('http')>('http') }));

const SECRET = 'synthetic-secret-123456';
/** Public address, so the SSRF guard accepts it; requests are rerouted to the local app. */
const PUBLIC_URL = 'http://8.8.8.8/synthetic/webhook-delivery/receiver';

const STATUS_PATH = '/synthetic/webhook-delivery';
const ENV = {
  SYNTHETIC_WEBHOOK_URL: PUBLIC_URL,
  SYNTHETIC_WEBHOOK_SECRET: SECRET,
  SYNTHETIC_WEBHOOK_TIMEOUT_MS: '1500',
  SYNTHETIC_WEBHOOK_INTERVAL_MS: '60000',
};

describe('synthetic webhook delivery check (#1105)', () => {
  let app: INestApplication;
  let check: SyntheticWebhookCheckService;
  let relay: OutboxRelayService;
  let webhook: WebhookService;
  let outbox: OutboxService;
  let metrics: MetricsService;
  let targets: string[];
  let relayTimer: NodeJS.Timeout | undefined;

  async function start(env: Record<string, string> = ENV): Promise<void> {
    Object.assign(process.env, env);
    resetEnvConfig();
    validateEnv();

    const module = await Test.createTestingModule({
      controllers: [SyntheticWebhookController],
      providers: [
        SyntheticWebhookCheckService,
        WebhookService,
        OutboxService,
        OutboxPublisherService,
        OutboxEventDispatcher,
        OutboxRelayService,
        MetricsService,
        { provide: REDIS_CLIENT, useValue: null },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.listen(0);

    check = module.get(SyntheticWebhookCheckService);
    relay = module.get(OutboxRelayService);
    webhook = module.get(WebhookService);
    outbox = module.get(OutboxService);
    metrics = module.get(MetricsService);
    relay.onModuleDestroy(); // each test drives the relay itself

    const { port } = app.getHttpServer().address() as AddressInfo;
    const realRequest = jest.requireActual<typeof import('http')>('http').request;
    targets = [];
    jest.spyOn(jest.requireMock<typeof import('http')>('http'), 'request').mockImplementation(((
      url: string,
      options: never,
      cb: never,
    ) => {
      if (typeof url !== 'string') return (realRequest as any)(url, options, cb); // supertest
      targets.push(url);
      const local = `http://127.0.0.1:${port}${new URL(url).pathname}`;
      return realRequest(local, options, cb);
    }) as never);
  }

  function runRelay(): void {
    relayTimer = setInterval(() => void relay.runOnce(), 50);
  }

  afterEach(async () => {
    if (relayTimer) clearInterval(relayTimer);
    relayTimer = undefined;
    jest.restoreAllMocks();
    await app.close();
    for (const key of Object.keys(ENV)) delete process.env[key];
    resetEnvConfig();
    validateEnv();
  });

  it('passes when the event makes it through the queue, the relay and HTTP', async () => {
    await start();
    runRelay();

    await expect(check.runOnce()).resolves.toBe(true);

    expect(targets).toEqual([PUBLIC_URL]);
    const exported = metrics.toPrometheus();
    expect(exported).toContain('synthetic_webhook_delivery_up 1');
    expect(exported).toContain('synthetic_webhook_checks_total{result="success"} 1');
    expect(exported).toContain('synthetic_webhook_delivery_duration_seconds_count 1');
    const res = await request(app.getHttpServer()).get(STATUS_PATH).expect(200);
    expect(res.body).toMatchObject({ status: 'ok', latencyMs: expect.any(Number) });
  });

  it('fails when the relay worker is not running', async () => {
    await start();

    await expect(check.runOnce()).resolves.toBe(false);

    const exported = metrics.toPrometheus();
    expect(exported).toContain('synthetic_webhook_delivery_up 0');
    expect(exported).toContain('synthetic_webhook_checks_total{result="failure"} 1');
    await request(app.getHttpServer()).get(STATUS_PATH).expect(503);
  });

  it('fails when the event cannot be queued', async () => {
    await start();
    jest.spyOn(webhook, 'dispatch').mockRejectedValue(new Error('redis down'));
    await expect(check.runOnce()).resolves.toBe(false);
  });

  it('never reaches real subscribers, and the test endpoint gets no real events', async () => {
    await start();
    await webhook.register('subscriber', 'http://8.8.4.4/hook', 'subscriber-secret-123');
    runRelay();
    await check.runOnce();
    expect(targets).toEqual([PUBLIC_URL]);

    targets.length = 0;
    await webhook.deliver('gig.created', {}).catch(() => undefined); // local app answers 404
    expect(targets).toEqual(['http://8.8.4.4/hook']);
  });

  it('drops events whose check is over instead of retrying them after an outage', async () => {
    await start();
    await webhook.dispatch(SYNTHETIC_WEBHOOK_EVENT, { token: 'old', expiresAt: Date.now() - 1 });
    const retry = jest.spyOn(outbox, 'retry');

    await expect(relay.runOnce()).resolves.toBe(1);

    expect(targets).toEqual([]);
    expect(retry).not.toHaveBeenCalled();
  });

  it('reports pending before the first check, then stale if checks stop', async () => {
    await start();
    expect(check.getStatus()).toEqual({ status: 'pending' });
    expect(check.getStatus(Date.now() + 10 * 60_000)).toEqual({ status: 'stale' });
  });

  it('is disabled, and reports so with a 200, when not configured', async () => {
    await start({});
    const res = await request(app.getHttpServer()).get(STATUS_PATH).expect(200);
    expect(res.body).toEqual({ status: 'disabled' });
    expect(metrics.toPrometheus()).not.toContain('synthetic_webhook');
  });

  it('shares receipts through Redis, as another replica may receive the delivery', async () => {
    await start();
    const keys = new Set<string>();
    const redis = Object.assign(new EventEmitter(), {
      set: jest.fn(async (key: string) => keys.add(key)),
      exists: jest.fn(async (key: string) => (keys.has(key) ? 1 : 0)),
    });
    const receiver = new SyntheticWebhookCheckService(webhook, metrics, redis as never);
    const sender = new SyntheticWebhookCheckService(webhook, metrics, redis as never);
    jest.spyOn(webhook, 'dispatch').mockImplementation(async (event, data) => {
      const body = { event, data };
      await receiver.receive(body, computeWebhookSignature(JSON.stringify(body), SECRET));
    });

    await expect(sender.runOnce()).resolves.toBe(true);
  });

  describe('receiver', () => {
    const body = { event: SYNTHETIC_WEBHOOK_EVENT, data: { token: 'abc', expiresAt: 1 } };
    const post = (payload: object, signature?: string) => {
      const req = request(app.getHttpServer()).post(`${STATUS_PATH}/receiver`);
      if (signature) req.set('X-TrustFlow-Signature', signature);
      return req.send(payload);
    };

    beforeEach(() => start());

    it('accepts a correctly signed synthetic event', async () => {
      await post(body, computeWebhookSignature(JSON.stringify(body), SECRET)).expect(204);
    });

    it('rejects missing, forged, expired and unrelated deliveries', async () => {
      const raw = JSON.stringify(body);
      const other = { event: 'gig.created', data: { token: 'abc' } };
      await post(body).expect(401);
      await post(body, computeWebhookSignature(raw, 'another-secret-123456')).expect(401);
      await post(body, computeWebhookSignature(raw, SECRET, Date.now() - 600_000)).expect(401);
      await post(other, computeWebhookSignature(JSON.stringify(other), SECRET)).expect(401);
    });
  });
});

describe('synthetic webhook configuration', () => {
  afterEach(() => {
    delete process.env.SYNTHETIC_WEBHOOK_URL;
    resetEnvConfig();
    validateEnv();
  });

  it('requires the URL and the secret together', () => {
    process.env.SYNTHETIC_WEBHOOK_URL = PUBLIC_URL;
    resetEnvConfig();
    expect(() => validateEnv()).toThrow(/SYNTHETIC_WEBHOOK_SECRET/);
  });
});
