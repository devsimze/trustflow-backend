import { readFileSync } from 'fs';
import { join } from 'path';

// js-yaml ships with Jest (via istanbul), so no extra dependency is needed to read YAML here.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml') as { load(source: string): unknown };

/**
 * #1106 — every Prometheus rule needs a priority tier, and Alertmanager must only page for
 * P1 at any hour, P2 during business hours, and never for P3.
 */

const MONITORING = join(__dirname, '..', '..', '..', 'monitoring');

interface Rule {
  alert?: string;
  labels?: Record<string, string>;
}
interface Route {
  receiver?: string;
  matchers?: string[];
  continue?: boolean;
  active_time_intervals?: string[];
  mute_time_intervals?: string[];
  routes?: Route[];
}

const rules = (
  yaml.load(readFileSync(join(MONITORING, 'prometheus', 'alerts.yml'), 'utf8')) as {
    groups: { rules: Rule[] }[];
  }
).groups.flatMap(group => group.rules);

const alertmanager = yaml.load(
  readFileSync(join(MONITORING, 'alertmanager', 'alertmanager.yml'), 'utf8'),
) as {
  route: Route;
  time_intervals: { name: string }[];
  receivers: { name: string }[];
};

/** Receivers notified for `priority`, given whether business hours are active. */
function receiversFor(priority: string, businessHours: boolean): string[] {
  const notified: string[] = [];
  for (const route of alertmanager.route.routes ?? []) {
    if (!route.matchers?.includes(`priority="${priority}"`)) continue;
    const active =
      (!route.active_time_intervals || businessHours) &&
      (!route.mute_time_intervals || !businessHours);
    if (active && route.receiver) notified.push(route.receiver);
    if (!route.continue) return notified;
  }
  return notified.length ? notified : [alertmanager.route.receiver!];
}

describe('alert routing configuration (#1106)', () => {
  it('gives every alert rule a P1, P2 or P3 priority label', () => {
    for (const rule of rules) {
      expect({ alert: rule.alert, priority: rule.labels?.priority }).toEqual({
        alert: rule.alert,
        priority: expect.stringMatching(/^P[123]$/),
      });
    }
  });

  it.each([
    ['P1', true, ['oncall-page']],
    ['P1', false, ['oncall-page']],
    ['P2', true, ['oncall-page']],
    ['P2', false, ['oncall-low-urgency']],
    ['P3', true, ['oncall-low-urgency']],
    ['P3', false, []],
  ])('routes %s (business hours: %s) to %j', (priority, businessHours, expected) => {
    expect(receiversFor(priority, businessHours)).toEqual(expected);
  });

  it('only refers to receivers and time intervals that exist', () => {
    const receivers = alertmanager.receivers.map(r => r.name);
    const intervals = alertmanager.time_intervals.map(t => t.name);
    for (const route of [alertmanager.route, ...(alertmanager.route.routes ?? [])]) {
      expect(receivers).toContain(route.receiver);
      for (const name of [
        ...(route.active_time_intervals ?? []),
        ...(route.mute_time_intervals ?? []),
      ]) {
        expect(intervals).toContain(name);
      }
    }
  });
});
