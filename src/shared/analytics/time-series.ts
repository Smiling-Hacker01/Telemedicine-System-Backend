/**
 * Time series in calendar buckets (Phase 13): days, weeks (from Monday) or
 * months of a time zone. Every bucket from `from` to `to` is returned, with
 * zeros where nothing happened, so a chart never has gaps.
 */
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { isoDate, timeZone as timeZoneSchema } from "../validation/schemas.js";

export const INTERVALS = ["day", "week", "month"] as const;
export type Interval = (typeof INTERVALS)[number];

/** At most this many buckets per request: a year of days, five years of weeks, ten of months. */
export const MAX_BUCKETS: Record<Interval, number> = {
  day: 366,
  week: 262,
  month: 120,
};

const DAY_MS = 24 * 3600_000;

/** How many buckets [from, to] spans; dates are YYYY-MM-DD. */
export function bucketCount(from: string, to: string, interval: Interval) {
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  if (interval === "day")
    return Math.round((b.getTime() - a.getTime()) / DAY_MS) + 1;
  if (interval === "month") {
    return (
      (b.getUTCFullYear() - a.getUTCFullYear()) * 12 +
      (b.getUTCMonth() - a.getUTCMonth()) +
      1
    );
  }
  // Weeks start on Monday, as Postgres' date_trunc('week') does.
  const monday = (d: Date) => d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS;
  return Math.round((monday(b) - monday(a)) / (7 * DAY_MS)) + 1;
}

export const timeSeriesQuerySchema = z
  .object({
    /** First day, in `timeZone`. */
    from: isoDate("from"),
    /** Last day, included. */
    to: isoDate("to"),
    interval: z.enum(INTERVALS).default("day"),
    timeZone: timeZoneSchema("timeZone"),
  })
  .superRefine((q, ctx) => {
    if (q.from > q.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "from must not be after to",
      });
      return;
    }
    const n = bucketCount(q.from, q.to, q.interval);
    if (n > MAX_BUCKETS[q.interval]) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `At most ${MAX_BUCKETS[q.interval]} ${q.interval}s per request (this range has ${n})`,
      });
    }
  });

export type TimeSeriesQuery = z.infer<typeof timeSeriesQuerySchema>;

/**
 * The shared part of a bucketed query: `bounds` (the range as instants) and
 * `buckets` (every bucket start, as a local timestamp). Bucket a column
 * with `bucketOf(column)`, keep rows inside `bounds`, and LEFT JOIN onto
 * `buckets` so empty buckets stay.
 */
export function seriesFrame(q: TimeSeriesQuery) {
  const step = `1 ${q.interval}`;
  return Prisma.sql`
    bounds AS (
      SELECT (${q.from}::date)::timestamp AT TIME ZONE ${q.timeZone} AS lo,
             ((${q.to}::date + 1))::timestamp AT TIME ZONE ${q.timeZone} AS hi
    ),
    buckets AS (
      SELECT generate_series(
        date_trunc(${q.interval}, (${q.from}::date)::timestamp),
        date_trunc(${q.interval}, (${q.to}::date)::timestamp),
        ${step}::interval
      ) AS b
    )`;
}

export function bucketOf(q: TimeSeriesQuery, column: Prisma.Sql) {
  return Prisma.sql`date_trunc(${q.interval}, ${column} AT TIME ZONE ${q.timeZone})`;
}
