import {
  checkBusinessHours,
  computeWindow,
  isSameLocalDay,
  localDayRange,
  localParts,
  minutesFromLocalMidnight,
  overlaps,
  parseHHmm,
} from './window';

const CHICAGO = { timezone: 'America/Chicago', openTime: '08:00', closeTime: '18:00' };

describe('parseHHmm', () => {
  it.each([
    ['00:00', 0],
    ['08:30', 510],
    ['18:00', 1080],
    ['23:59', 1439],
  ])('parses %s', (input, expected) => {
    expect(parseHHmm(input)).toBe(expected);
  });

  it.each(['24:00', '8:00', '08:60', '', 'noon'])('rejects %s', (input) => {
    expect(() => parseHHmm(input)).toThrow(/Invalid time-of-day/);
  });
});

describe('computeWindow', () => {
  it('produces a half-open window of the service duration', () => {
    const w = computeWindow(new Date('2025-02-01T09:00:00Z'), 30);
    expect(w.start.toISOString()).toBe('2025-02-01T09:00:00.000Z');
    expect(w.end.toISOString()).toBe('2025-02-01T09:30:00.000Z');
  });

  it.each([0, -30, 1.5, NaN])('rejects invalid duration %s', (duration) => {
    expect(() => computeWindow(new Date('2025-02-01T09:00:00Z'), duration)).toThrow(
      /Invalid service duration/,
    );
  });

  it('rejects an invalid start date', () => {
    expect(() => computeWindow(new Date('nonsense'), 30)).toThrow(/not a valid date/);
  });
});

describe('localParts', () => {
  it('renders a UTC instant in the dealership zone (CST, UTC-6)', () => {
    expect(localParts(new Date('2025-02-01T15:00:00Z'), 'America/Chicago')).toEqual({
      year: 2025,
      month: 2,
      day: 1,
      hour: 9,
      minute: 0,
    });
  });

  it('accounts for daylight saving (CDT, UTC-5)', () => {
    expect(localParts(new Date('2025-07-01T15:00:00Z'), 'America/Chicago')).toEqual({
      year: 2025,
      month: 7,
      day: 1,
      hour: 10,
      minute: 0,
    });
  });

  it('renders local midnight as hour 0, not 24', () => {
    expect(localParts(new Date('2025-02-01T06:00:00Z'), 'America/Chicago').hour).toBe(0);
  });
});

describe('minutesFromLocalMidnight / isSameLocalDay', () => {
  it('converts parts to minutes', () => {
    expect(minutesFromLocalMidnight({ year: 2025, month: 2, day: 1, hour: 9, minute: 15 })).toBe(
      555,
    );
  });

  it('distinguishes local days', () => {
    const a = { year: 2025, month: 2, day: 1, hour: 23, minute: 0 };
    const b = { year: 2025, month: 2, day: 2, hour: 1, minute: 0 };
    expect(isSameLocalDay(a, a)).toBe(true);
    expect(isSameLocalDay(a, b)).toBe(false);
  });
});

describe('checkBusinessHours', () => {
  it('accepts a window fully inside opening hours', () => {
    // 09:00–09:30 local
    expect(checkBusinessHours(computeWindow(new Date('2025-02-01T15:00:00Z'), 30), CHICAGO)).toBe(
      null,
    );
  });

  it('accepts a window ending exactly at closing time', () => {
    // 17:30–18:00 local
    expect(checkBusinessHours(computeWindow(new Date('2025-02-01T23:30:00Z'), 30), CHICAGO)).toBe(
      null,
    );
  });

  it('accepts a window starting exactly at opening time', () => {
    // 08:00–08:30 local
    expect(checkBusinessHours(computeWindow(new Date('2025-02-01T14:00:00Z'), 30), CHICAGO)).toBe(
      null,
    );
  });

  it('rejects a start before opening', () => {
    // 07:30 local
    expect(checkBusinessHours(computeWindow(new Date('2025-02-01T13:30:00Z'), 30), CHICAGO)).toBe(
      'BEFORE_OPENING',
    );
  });

  it('rejects a service that would still be running at closing time', () => {
    // 17:30 local + 90 min -> 19:00 local
    expect(checkBusinessHours(computeWindow(new Date('2025-02-01T23:30:00Z'), 90), CHICAGO)).toBe(
      'ENDS_AFTER_CLOSING',
    );
  });

  it('rejects a window that crosses local midnight', () => {
    // 23:30 local + 60 min -> 00:30 the next day
    expect(checkBusinessHours(computeWindow(new Date('2025-02-02T05:30:00Z'), 60), CHICAGO)).toBe(
      'SPANS_MULTIPLE_DAYS',
    );
  });

  it('honours the dealership zone rather than the server zone', () => {
    // 15:00Z is 09:00 in Chicago (open) but 16:00 in Berlin (past a 15:00 close)
    const window = computeWindow(new Date('2025-02-01T15:00:00Z'), 30);
    expect(checkBusinessHours(window, CHICAGO)).toBe(null);
    expect(
      checkBusinessHours(window, { timezone: 'Europe/Berlin', openTime: '08:00', closeTime: '15:00' }),
    ).toBe('ENDS_AFTER_CLOSING');
  });

  describe('daylight saving transitions', () => {
    // US DST 2025: spring forward 09 Mar 02:00->03:00, fall back 02 Nov 02:00->01:00.
    it('keeps the real duration fixed across spring-forward', () => {
      // 01:30 CST + 60 min of *real* time lands at 03:30 CDT — the wall clock
      // jumps two hours because one hour does not exist locally.
      const w = computeWindow(new Date('2025-03-09T07:30:00Z'), 60);
      expect(w.end.getTime() - w.start.getTime()).toBe(60 * 60_000);
      expect(localParts(w.end, 'America/Chicago')).toMatchObject({ hour: 3, minute: 30 });
    });

    it('validates hours using the post-transition wall clock', () => {
      // 01:30 CDT on fall-back day + 60 real minutes -> 01:30 CST (clock repeats),
      // still before an 08:00 opening.
      const w = computeWindow(new Date('2025-11-02T06:30:00Z'), 60);
      expect(localParts(w.end, 'America/Chicago')).toMatchObject({ hour: 1, minute: 30 });
      expect(checkBusinessHours(w, CHICAGO)).toBe('BEFORE_OPENING');
    });

    it('accepts a normal appointment on a DST changeover day', () => {
      // 10:00 CDT on spring-forward day, well after the transition.
      expect(checkBusinessHours(computeWindow(new Date('2025-03-09T15:00:00Z'), 90), CHICAGO)).toBe(
        null,
      );
    });
  });
});

describe('overlaps', () => {
  const at = (s: string, e: string) => ({ start: new Date(s), end: new Date(e) });

  it('is false when one window ends exactly as the other begins', () => {
    expect(
      overlaps(
        at('2025-02-01T09:00:00Z', '2025-02-01T09:30:00Z'),
        at('2025-02-01T09:30:00Z', '2025-02-01T10:00:00Z'),
      ),
    ).toBe(false);
  });

  it.each([
    ['partial front', '2025-02-01T08:45:00Z', '2025-02-01T09:15:00Z'],
    ['partial back', '2025-02-01T09:15:00Z', '2025-02-01T09:45:00Z'],
    ['identical', '2025-02-01T09:00:00Z', '2025-02-01T09:30:00Z'],
    ['enclosing', '2025-02-01T08:00:00Z', '2025-02-01T11:00:00Z'],
    ['enclosed', '2025-02-01T09:10:00Z', '2025-02-01T09:20:00Z'],
  ])('is true for %s', (_label, start, end) => {
    expect(overlaps(at('2025-02-01T09:00:00Z', '2025-02-01T09:30:00Z'), at(start, end))).toBe(true);
  });

  it('is false for disjoint windows', () => {
    expect(
      overlaps(
        at('2025-02-01T09:00:00Z', '2025-02-01T09:30:00Z'),
        at('2025-02-01T11:00:00Z', '2025-02-01T11:30:00Z'),
      ),
    ).toBe(false);
  });
});

describe('localDayRange', () => {
  it('brackets a winter day in Chicago (UTC-6)', () => {
    const day = localDayRange('2025-02-03', 'America/Chicago');
    expect(day.start.toISOString()).toBe('2025-02-03T06:00:00.000Z');
    expect(day.end.toISOString()).toBe('2025-02-04T06:00:00.000Z');
  });

  it('brackets a summer day in Chicago (UTC-5, DST in effect)', () => {
    const day = localDayRange('2025-07-03', 'America/Chicago');
    expect(day.start.toISOString()).toBe('2025-07-03T05:00:00.000Z');
    expect(day.end.toISOString()).toBe('2025-07-04T05:00:00.000Z');
  });

  it('is 23 hours long on the spring-forward day', () => {
    // The day the clocks jump 02:00 -> 03:00 loses an hour; a naive start + 24h
    // would spill an hour of the next morning onto this day's board.
    const day = localDayRange('2025-03-09', 'America/Chicago');
    expect(day.end.getTime() - day.start.getTime()).toBe(23 * 60 * 60 * 1000);
  });

  it('is 25 hours long on the fall-back day', () => {
    const day = localDayRange('2025-11-02', 'America/Chicago');
    expect(day.end.getTime() - day.start.getTime()).toBe(25 * 60 * 60 * 1000);
  });

  it('rolls over the end of a month', () => {
    const day = localDayRange('2025-01-31', 'America/Chicago');
    expect(day.end.toISOString()).toBe('2025-02-01T06:00:00.000Z');
  });

  it('rolls over the end of a year', () => {
    const day = localDayRange('2025-12-31', 'UTC');
    expect(day.start.toISOString()).toBe('2025-12-31T00:00:00.000Z');
    expect(day.end.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('handles a zone ahead of UTC', () => {
    const day = localDayRange('2025-02-03', 'Asia/Tokyo');
    expect(day.start.toISOString()).toBe('2025-02-02T15:00:00.000Z');
    expect(day.end.toISOString()).toBe('2025-02-03T15:00:00.000Z');
  });

  it('handles a half-hour offset zone', () => {
    const day = localDayRange('2025-02-03', 'Asia/Kolkata');
    expect(day.start.toISOString()).toBe('2025-02-02T18:30:00.000Z');
  });

  it('rejects a malformed date', () => {
    expect(() => localDayRange('03/02/2025', 'America/Chicago')).toThrow(/expected YYYY-MM-DD/);
  });
});
