import {
  assertTimeZone,
  BusinessHours,
  isBusinessHours,
  parseDays,
  parseHoursRange,
  parsePriorityOverrides,
  routeAlert,
} from './alert-routing';

const HOURS: BusinessHours = {
  ...parseHoursRange('09:00-18:00'),
  days: parseDays('1-5'),
  timeZone: 'UTC',
};

// 2026-12-16 is a Wednesday, 2026-12-19 a Saturday.
const WED_3AM = new Date('2026-12-16T03:00:00Z');
const WED_NOON = new Date('2026-12-16T12:00:00Z');
const SAT_NOON = new Date('2026-12-19T12:00:00Z');

describe('alert routing (#1106)', () => {
  describe('routeAlert', () => {
    it.each([
      ['P1', WED_NOON, 'high'],
      ['P1', WED_3AM, 'high'],
      ['P1', SAT_NOON, 'high'],
      ['P2', WED_NOON, 'high'],
      ['P2', WED_3AM, 'low'],
      ['P2', SAT_NOON, 'low'],
      ['P3', WED_NOON, 'low'],
      ['P3', WED_3AM, 'low'],
    ] as const)('%s at %s → %s urgency', (priority, at, urgency) => {
      expect(routeAlert(priority, at, HOURS)).toMatchObject({ priority, urgency });
    });
  });

  describe('isBusinessHours', () => {
    it('includes the start and excludes the end of the day', () => {
      expect(isBusinessHours(new Date('2026-12-16T09:00:00Z'), HOURS)).toBe(true);
      expect(isBusinessHours(new Date('2026-12-16T17:59:00Z'), HOURS)).toBe(true);
      expect(isBusinessHours(new Date('2026-12-16T18:00:00Z'), HOURS)).toBe(false);
      expect(isBusinessHours(new Date('2026-12-16T08:59:00Z'), HOURS)).toBe(false);
    });

    it('uses the configured time zone, including the day boundary', () => {
      const lagos = { ...HOURS, timeZone: 'Africa/Lagos' }; // UTC+1
      expect(isBusinessHours(new Date('2026-12-16T08:30:00Z'), lagos)).toBe(true);
      expect(isBusinessHours(new Date('2026-12-16T17:30:00Z'), lagos)).toBe(false);
      // Friday 23:30 UTC is already Saturday in Tokyo.
      const tokyo = { ...HOURS, ...parseHoursRange('00:00-24:00'), timeZone: 'Asia/Tokyo' };
      expect(isBusinessHours(new Date('2026-12-18T23:30:00Z'), tokyo)).toBe(false);
    });
  });

  describe('parsing', () => {
    it('parses hours, days and overrides', () => {
      expect(parseHoursRange('08:30-17:00')).toEqual({ startMinute: 510, endMinute: 1020 });
      expect([...parseDays('1-3,6')]).toEqual([1, 2, 3, 6]);
      expect(parsePriorityOverrides(' memory:P2, redis:P3 ')).toEqual({
        memory: 'P2',
        redis: 'P3',
      });
      expect(parsePriorityOverrides(undefined)).toEqual({});
    });

    it.each([
      () => parseHoursRange('9-17'),
      () => parseHoursRange('18:00-09:00'),
      () => parseHoursRange('09:75-10:00'),
      () => parseDays('0-5'),
      () => parseDays('5-1'),
      () => parsePriorityOverrides('memory:P4'),
      () => assertTimeZone('Mars/Olympus'),
    ])('rejects invalid input %#', parse => {
      expect(parse).toThrow();
    });
  });
});
