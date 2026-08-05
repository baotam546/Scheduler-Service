/**
 * Time-window arithmetic and business-hours validation.
 *
 * Pure functions with no I/O — the trickiest correctness in this service after
 * the exclusion constraints lives here, so it is kept isolated and exhaustively
 * unit tested.
 *
 * Two rules govern everything below:
 *
 *  1. Windows are half-open: [start, end). A 09:00–09:30 booking does not
 *     conflict with a 09:30–10:00 one. This matches the `tstzrange(..., '[)')`
 *     the database generates, so application and database agree by construction.
 *
 *  2. Instants are absolute (UTC); only *presentation* is local. Duration is
 *     added in absolute time, then the result is rendered into the dealership's
 *     zone to check opening hours. Doing it the other way round — adding minutes
 *     to a wall clock — produces an appointment of the wrong real-world length
 *     across a DST transition.
 */

export interface TimeWindow {
  start: Date;
  end: Date;
}

export interface BusinessHours {
  timezone: string;
  /** Local wall-clock "HH:mm". */
  openTime: string;
  /** Local wall-clock "HH:mm". */
  closeTime: string;
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "08:30" -> 510 minutes after local midnight. */
export function parseHHmm(value: string): number {
  const match = HHMM.exec(value);
  if (!match) {
    throw new Error(`Invalid time-of-day '${value}', expected HH:mm`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Renders an absolute instant as wall-clock parts in the given IANA zone.
 * Intl carries the full tz database, so DST offsets are handled without
 * shipping a date library or hand-maintaining offset tables.
 */
export function localParts(instant: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(instant);

  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((p) => p.type === type);
    if (!found) throw new Error(`Timezone '${timeZone}' produced no '${type}' part`);
    return Number(found.value);
  };

  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
  };
}

export function minutesFromLocalMidnight(parts: LocalParts): number {
  return parts.hour * 60 + parts.minute;
}

export function isSameLocalDay(a: LocalParts, b: LocalParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/** [desiredStart, desiredStart + durationMinutes) */
export function computeWindow(desiredStart: Date, durationMinutes: number): TimeWindow {
  if (!Number.isFinite(desiredStart.getTime())) {
    throw new Error('desiredStart is not a valid date');
  }
  if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
    throw new Error(`Invalid service duration '${durationMinutes}', expected positive minutes`);
  }
  return {
    start: desiredStart,
    end: new Date(desiredStart.getTime() + durationMinutes * 60_000),
  };
}

export type HoursViolation =
  | 'BEFORE_OPENING'
  | 'ENDS_AFTER_CLOSING'
  | 'SPANS_MULTIPLE_DAYS'
  | null;

/**
 * The *entire* window must sit inside one local business day — a service that
 * would still be on the lift at closing time is rejected up front rather than
 * discovered by a technician at 18:00.
 */
export function checkBusinessHours(window: TimeWindow, hours: BusinessHours): HoursViolation {
  const open = parseHHmm(hours.openTime);
  const close = parseHHmm(hours.closeTime);

  const startLocal = localParts(window.start, hours.timezone);
  const endLocal = localParts(window.end, hours.timezone);

  if (!isSameLocalDay(startLocal, endLocal)) {
    return 'SPANS_MULTIPLE_DAYS';
  }
  if (minutesFromLocalMidnight(startLocal) < open) {
    return 'BEFORE_OPENING';
  }
  if (minutesFromLocalMidnight(endLocal) > close) {
    return 'ENDS_AFTER_CLOSING';
  }
  return null;
}

/** True when two half-open windows share any instant. */
export function overlaps(a: TimeWindow, b: TimeWindow): boolean {
  return a.start.getTime() < b.end.getTime() && a.end.getTime() > b.start.getTime();
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * How far the zone is ahead of UTC at this instant, in milliseconds.
 *
 * Derived from the tz database via Intl rather than stored, so DST is correct
 * without a date library. `localParts` is minute-granular, so the instant is
 * truncated to the same precision before differencing — otherwise the seconds
 * component would leak into the offset.
 */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = localParts(instant, timeZone);
  const asIfUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return asIfUtc - Math.floor(instant.getTime() / 60_000) * 60_000;
}

/**
 * The absolute instant at which a local wall-clock midnight occurs.
 *
 * Resolved twice: the offset that applies *at* the answer can differ from the
 * offset at the initial guess when the day sits on a DST boundary, so the first
 * correction is used only to find the right side of the transition.
 */
function localMidnight(year: number, month: number, day: number, timeZone: string): Date {
  const wallClock = Date.UTC(year, month - 1, day, 0, 0);
  const firstPass = new Date(wallClock - zoneOffsetMs(new Date(wallClock), timeZone));
  return new Date(wallClock - zoneOffsetMs(firstPass, timeZone));
}

/**
 * The absolute instants bounding one local calendar day: `[00:00, next 00:00)`.
 *
 * Callers filter appointments by "the day a dealership is working", which is a
 * local-wall-clock notion — a UTC day would cut a Chicago afternoon in half.
 * The end is computed from the *next* local midnight rather than start + 24h,
 * so DST days that are 23 or 25 hours long still cover exactly one business day.
 */
export function localDayRange(isoDate: string, timeZone: string): TimeWindow {
  const match = ISO_DATE.exec(isoDate);
  if (!match) {
    throw new Error(`Invalid date '${isoDate}', expected YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // Date.UTC normalises day overflow, so the 31st of a 31-day month rolls into
  // the 1st of the next without any month-length table here.
  const nextDay = new Date(Date.UTC(year, month - 1, day + 1));

  return {
    start: localMidnight(year, month, day, timeZone),
    end: localMidnight(
      nextDay.getUTCFullYear(),
      nextDay.getUTCMonth() + 1,
      nextDay.getUTCDate(),
      timeZone,
    ),
  };
}
