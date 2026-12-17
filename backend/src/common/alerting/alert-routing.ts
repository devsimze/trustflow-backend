/**
 * Time-of-day aware alert routing (#1106).
 *
 * Every alert carries a priority tier in addition to its state. The tier and the time it
 * fires decide how urgently on-call is notified:
 *
 * - `P1` (outage): always pages (`urgency: 'high'`).
 * - `P2` (degraded): pages during business hours; outside them it goes out with
 *   `urgency: 'low'`, for a non-paging channel to pick up.
 * - `P3` (low priority): never pages (`urgency: 'low'`).
 *
 * The same tiers are used as the `priority` label on the Prometheus rules in
 * monitoring/prometheus/alerts.yml, which Alertmanager routes the same way.
 */
export type AlertPriority = 'P1' | 'P2' | 'P3';
export type AlertUrgency = 'high' | 'low';

export const ALERT_PRIORITIES: readonly AlertPriority[] = ['P1', 'P2', 'P3'];

export interface BusinessHours {
  /** Minutes after local midnight the working day starts (inclusive). */
  startMinute: number;
  /** Minutes after local midnight the working day ends (exclusive). */
  endMinute: number;
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  days: ReadonlySet<number>;
  /** IANA time zone the hours are in, e.g. `Europe/London`. */
  timeZone: string;
}

export interface AlertRoute {
  priority: AlertPriority;
  urgency: AlertUrgency;
  businessHours: boolean;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Parses `HH:MM-HH:MM`. Throws on anything else, or on an empty range. */
export function parseHoursRange(value: string): { startMinute: number; endMinute: number } {
  const match = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(value);
  if (!match) throw new Error(`expected HH:MM-HH:MM, got "${value}"`);
  const [h1, m1, h2, m2] = match.slice(1).map(Number);
  const startMinute = h1 * 60 + m1;
  const endMinute = h2 * 60 + m2;
  if (m1 > 59 || m2 > 59 || startMinute > 24 * 60 || endMinute > 24 * 60) {
    throw new Error(`invalid time in "${value}"`);
  }
  if (startMinute >= endMinute) throw new Error(`"${value}" must end after it starts`);
  return { startMinute, endMinute };
}

/** Parses ISO weekdays as a list and/or ranges, e.g. `1-5` or `1,2,3,4,5,6`. */
export function parseDays(value: string): Set<number> {
  const days = new Set<number>();
  for (const part of value.split(',').map(p => p.trim())) {
    const match = /^([1-7])(?:-([1-7]))?$/.exec(part);
    if (!match) throw new Error(`expected ISO weekdays 1-7 such as "1-5", got "${value}"`);
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from > to) throw new Error(`"${part}" must end after it starts`);
    for (let day = from; day <= to; day++) days.add(day);
  }
  return days;
}

/** Throws when `timeZone` is not an IANA zone the runtime knows. */
export function assertTimeZone(timeZone: string): void {
  new Intl.DateTimeFormat('en-US', { timeZone });
}

/** Parses `check:P1,other:P3` into a map. */
export function parsePriorityOverrides(value: string | undefined): Record<string, AlertPriority> {
  const overrides: Record<string, AlertPriority> = {};
  if (!value) return overrides;
  for (const part of value
    .split(',')
    .map(p => p.trim())
    .filter(Boolean)) {
    const [name, priority] = part.split(':').map(p => p.trim());
    if (!name || !ALERT_PRIORITIES.includes(priority as AlertPriority)) {
      throw new Error(`expected name:P1|P2|P3, got "${part}"`);
    }
    overrides[name] = priority as AlertPriority;
  }
  return overrides;
}

export function isBusinessHours(now: Date, hours: BusinessHours): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: hours.timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  const day = WEEKDAYS[get('weekday')];
  const minute = Number(get('hour')) * 60 + Number(get('minute'));
  return hours.days.has(day) && minute >= hours.startMinute && minute < hours.endMinute;
}

export function routeAlert(priority: AlertPriority, now: Date, hours: BusinessHours): AlertRoute {
  const businessHours = isBusinessHours(now, hours);
  const urgency: AlertUrgency =
    priority === 'P1' || (priority === 'P2' && businessHours) ? 'high' : 'low';
  return { priority, urgency, businessHours };
}
