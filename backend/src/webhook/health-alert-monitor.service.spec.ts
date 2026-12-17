import { HealthAlertMonitorService } from './health-alert-monitor.service';
import { HealthService } from '../monitoring/health.service';
import { WebhookService } from './webhook.service';
import { validateEnv } from '../config/env.config';

validateEnv();

describe('HealthAlertMonitorService', () => {
  function build(checksSequence: Array<Record<string, boolean>>) {
    let call = 0;
    const health = {
      check: jest.fn().mockImplementation(() => {
        const checks = checksSequence[Math.min(call, checksSequence.length - 1)];
        call++;
        return Promise.resolve({ status: 'ok', checks, uptime: 0 });
      }),
    } as unknown as HealthService;

    const dispatch = jest.fn().mockResolvedValue(undefined);
    const webhook = { dispatch } as unknown as WebhookService;

    return { monitor: new HealthAlertMonitorService(health, webhook), dispatch };
  }

  it('does not alert while every dependency stays healthy', async () => {
    const { monitor, dispatch } = build([{ redis: true, database: true }]);

    await monitor.runOnce();

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('alerts once on the transition to unhealthy, not again on the next identical poll', async () => {
    const { monitor, dispatch } = build([
      { redis: false, database: true },
      { redis: false, database: true },
    ]);

    await monitor.runOnce();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      'health.dependency_alert',
      expect.objectContaining({ check: 'redis', decision: 'fired' }),
    );

    await monitor.runOnce();
    expect(dispatch).toHaveBeenCalledTimes(1); // still unhealthy, reminder not due yet
  });

  it('alerts recovery once the dependency becomes healthy again', async () => {
    const { monitor, dispatch } = build([
      { redis: false, database: true },
      { redis: true, database: true },
      { redis: true, database: true },
    ]);

    await monitor.runOnce();
    await monitor.runOnce();
    expect(dispatch).toHaveBeenLastCalledWith(
      'health.dependency_alert',
      expect.objectContaining({ check: 'redis', decision: 'recovered' }),
    );

    await monitor.runOnce();
    expect(dispatch).toHaveBeenCalledTimes(2); // no further alert once healthy
  });

  it('tracks independent dependencies separately', async () => {
    const { monitor, dispatch } = build([{ redis: false, database: false }]);

    await monitor.runOnce();

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledWith(
      'health.dependency_alert',
      expect.objectContaining({ check: 'redis' }),
    );
    expect(dispatch).toHaveBeenCalledWith(
      'health.dependency_alert',
      expect.objectContaining({ check: 'database' }),
    );
  });
});

describe('HealthAlertMonitorService routing by priority and time of day (#1106)', () => {
  // 2026-12-16 is a Wednesday; business hours default to 09:00-18:00 UTC, Monday-Friday.
  const WED_3AM = new Date('2026-12-16T03:00:00Z');
  const WED_NOON = new Date('2026-12-16T12:00:00Z');

  afterEach(() => jest.useRealTimers());

  async function alertFor(check: string, at: Date) {
    jest.useFakeTimers({ now: at, doNotFake: ['nextTick', 'setImmediate'] });
    const health = {
      check: jest.fn().mockResolvedValue({ status: 'ok', checks: { [check]: false }, uptime: 0 }),
    } as unknown as HealthService;
    const dispatch = jest.fn().mockResolvedValue(undefined);
    await new HealthAlertMonitorService(health, {
      dispatch,
    } as unknown as WebhookService).runOnce();
    return dispatch.mock.calls[0][1];
  }

  it('pages for an outage-level check at 3am', async () => {
    await expect(alertFor('database', WED_3AM)).resolves.toMatchObject({
      priority: 'P1',
      urgency: 'high',
      businessHours: false,
    });
  });

  it('does not page for a degraded check at 3am, but does at noon', async () => {
    await expect(alertFor('eventIngestion', WED_3AM)).resolves.toMatchObject({
      priority: 'P2',
      urgency: 'low',
    });
    await expect(alertFor('eventIngestion', WED_NOON)).resolves.toMatchObject({
      priority: 'P2',
      urgency: 'high',
      businessHours: true,
    });
  });

  it('never pages for a low-priority check', async () => {
    await expect(alertFor('memory', WED_NOON)).resolves.toMatchObject({
      priority: 'P3',
      urgency: 'low',
    });
  });
});
