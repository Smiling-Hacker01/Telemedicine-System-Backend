/**
 * IANA time-zone arithmetic on top of `Intl` (no dependency).
 *
 * The core is `zonedTimeToUtc`: the instant at which the wall clock in `tz`
 * shows a given local date and time. DST is handled explicitly:
 *  - a local time that does not exist (spring-forward gap) resolves to the
 *    same wall-clock distance after the gap (02:30 in a 02:00→03:00 gap is
 *    03:30), the usual "shift forward" rule;
 *  - an ambiguous local time (fall-back overlap) resolves to the earlier
 *    instant.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** True for any time zone this runtime's `Intl` knows (e.g. "Asia/Kolkata", "UTC"). */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    formatterFor(tz);
    return true;
  } catch {
    return false;
  }
}

/** Offset of `tz` from UTC at `instant`, in milliseconds (IST = +19 800 000). */
export function timeZoneOffsetMs(instant: Date, tz: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(tz).formatToParts(instant)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
  // Formatting drops milliseconds; compare at second precision.
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * The UTC instant at which the clock in `tz` reads `date` (YYYY-MM-DD) plus
 * `minutes` after local midnight. `minutes` may be 1440 (the next midnight).
 */
export function zonedTimeToUtc(
  date: string,
  minutes: number,
  tz: string,
): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d) + minutes * 60_000;
  // The offsets in force just before and just after this wall time.
  const before = timeZoneOffsetMs(new Date(wall - 86_400_000), tz);
  const after = timeZoneOffsetMs(new Date(wall + 86_400_000), tz);
  const candidates = [wall - before, wall - after]
    // A candidate is valid when the clock really reads `wall` at it.
    .filter((t) => t + timeZoneOffsetMs(new Date(t), tz) === wall)
    .sort((a, b) => a - b);
  if (candidates.length > 0) return new Date(candidates[0]!);
  // Spring-forward gap: no instant shows this wall time. Shift forward by
  // the size of the gap (equivalently, read it with the earlier offset).
  return new Date(wall - before);
}

/** The [start, end) UTC instants of the calendar day `date` in `tz`. */
export function zonedDayBounds(
  date: string,
  tz: string,
): { start: Date; end: Date } {
  return {
    start: zonedTimeToUtc(date, 0, tz),
    end: zonedTimeToUtc(date, 24 * 60, tz),
  };
}

/** The calendar date (`YYYY-MM-DD`) the clock in `tz` shows at `instant`. */
export function zonedDate(instant: Date, tz: string): string {
  return new Date(instant.getTime() + timeZoneOffsetMs(instant, tz))
    .toISOString()
    .slice(0, 10);
}

/** `date` moved by `days` calendar days (no time zone involved). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}
