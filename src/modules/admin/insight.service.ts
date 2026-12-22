/**
 * Admin insight (Phase 13): bookings and revenue over time, a doctor's
 * earnings over time, and the audit log as a streamed CSV.
 *
 * Revenue is counted when money moves: a payment on the day it was paid, a
 * refund on the day the provider settled it, a lost dispute on the day it
 * was decided. Net revenue for a bucket is what came in minus what went
 * back in that bucket, so the buckets add up to the period's total.
 */
import { AuditOutcome, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import {
  bucketOf,
  seriesFrame,
  type TimeSeriesQuery,
} from "../../shared/analytics/time-series.js";
import { isoDateTime, text, uuid } from "../../shared/validation/schemas.js";

const zero = () => new Prisma.Decimal(0);

interface RevenueRow {
  start: string;
  bookings: number;
  completed: number;
  cancelled: number;
  payments: number;
  gross: Prisma.Decimal;
  refunded: Prisma.Decimal;
  disputesLost: Prisma.Decimal;
}

export async function revenueSeries(q: TimeSeriesQuery) {
  const rows = await prisma.$queryRaw<RevenueRow[]>`
    WITH ${seriesFrame(q)},
    booked AS (
      SELECT ${bucketOf(q, Prisma.sql`c."createdAt"`)} AS b,
             count(*)::int AS bookings,
             count(*) FILTER (WHERE c.status = 'COMPLETED')::int AS completed,
             count(*) FILTER (WHERE c.status = 'CANCELLED')::int AS cancelled
      FROM consultations c, bounds
      WHERE c."createdAt" >= bounds.lo AND c."createdAt" < bounds.hi
      GROUP BY 1
    ),
    paid AS (
      SELECT ${bucketOf(q, Prisma.sql`p."paidAt"`)} AS b,
             count(*)::int AS payments, sum(p.amount) AS gross
      FROM payments p, bounds
      WHERE p."paidAt" >= bounds.lo AND p."paidAt" < bounds.hi
      GROUP BY 1
    ),
    refunded AS (
      SELECT ${bucketOf(q, Prisma.sql`r."settledAt"`)} AS b, sum(r.amount) AS refunded
      FROM refunds r, bounds
      WHERE r.status = 'PROCESSED'
        AND r."settledAt" >= bounds.lo AND r."settledAt" < bounds.hi
      GROUP BY 1
    ),
    lost AS (
      SELECT ${bucketOf(q, Prisma.sql`d."resolvedAt"`)} AS b, sum(d.amount) AS lost
      FROM disputes d, bounds
      WHERE d.status = 'LOST'
        AND d."resolvedAt" >= bounds.lo AND d."resolvedAt" < bounds.hi
      GROUP BY 1
    )
    SELECT to_char(buckets.b, 'YYYY-MM-DD') AS start,
           coalesce(booked.bookings, 0) AS bookings,
           coalesce(booked.completed, 0) AS completed,
           coalesce(booked.cancelled, 0) AS cancelled,
           coalesce(paid.payments, 0) AS payments,
           coalesce(paid.gross, 0)::numeric(14, 2) AS gross,
           coalesce(refunded.refunded, 0)::numeric(14, 2) AS refunded,
           coalesce(lost.lost, 0)::numeric(14, 2) AS "disputesLost"
    FROM buckets
    LEFT JOIN booked USING (b)
    LEFT JOIN paid USING (b)
    LEFT JOIN refunded USING (b)
    LEFT JOIN lost USING (b)
    ORDER BY buckets.b`;

  const buckets = rows.map((r) => ({
    ...r,
    netRevenue: r.gross.minus(r.refunded).minus(r.disputesLost),
  }));
  const totals = buckets.reduce(
    (t, b) => ({
      bookings: t.bookings + b.bookings,
      completed: t.completed + b.completed,
      cancelled: t.cancelled + b.cancelled,
      payments: t.payments + b.payments,
      gross: t.gross.plus(b.gross),
      refunded: t.refunded.plus(b.refunded),
      disputesLost: t.disputesLost.plus(b.disputesLost),
      netRevenue: t.netRevenue.plus(b.netRevenue),
    }),
    {
      bookings: 0,
      completed: 0,
      cancelled: 0,
      payments: 0,
      gross: zero(),
      refunded: zero(),
      disputesLost: zero(),
      netRevenue: zero(),
    },
  );
  return { ...q, currency: "INR", buckets, totals };
}

interface EarningsRow {
  start: string;
  consultations: number;
  earned: Prisma.Decimal;
  reversed: Prisma.Decimal;
  net: Prisma.Decimal;
}

/** A doctor's share over time, from the ledger (after the platform fee). */
export async function earningsSeries(doctorId: string, q: TimeSeriesQuery) {
  const rows = await prisma.$queryRaw<EarningsRow[]>`
    WITH ${seriesFrame(q)},
    e AS (
      SELECT ${bucketOf(q, Prisma.sql`l."createdAt"`)} AS b,
             count(*) FILTER (WHERE l.type = 'EARNING')::int AS consultations,
             coalesce(sum(l."netAmount") FILTER (WHERE l.type = 'EARNING'), 0) AS earned,
             coalesce(-sum(l."netAmount") FILTER (WHERE l.type = 'REVERSAL'), 0) AS reversed,
             sum(l."netAmount") AS net
      FROM doctor_ledger_entries l, bounds
      WHERE l."doctorId" = ${doctorId}::uuid
        AND l."createdAt" >= bounds.lo AND l."createdAt" < bounds.hi
      GROUP BY 1
    )
    SELECT to_char(buckets.b, 'YYYY-MM-DD') AS start,
           coalesce(e.consultations, 0) AS consultations,
           coalesce(e.earned, 0)::numeric(14, 2) AS earned,
           coalesce(e.reversed, 0)::numeric(14, 2) AS reversed,
           coalesce(e.net, 0)::numeric(14, 2) AS net
    FROM buckets LEFT JOIN e USING (b)
    ORDER BY buckets.b`;
  const totals = rows.reduce(
    (t, r) => ({
      consultations: t.consultations + r.consultations,
      earned: t.earned.plus(r.earned),
      reversed: t.reversed.plus(r.reversed),
      net: t.net.plus(r.net),
    }),
    { consultations: 0, earned: zero(), reversed: zero(), net: zero() },
  );
  return { ...q, currency: "INR", buckets: rows, totals };
}

// ---- the audit log as CSV ----------------------------------------------------

/** Rows read per query; the export never holds more than this many. */
export const EXPORT_BATCH = 1000;
const MAX_EXPORT_DAYS = 366;

export const auditExportQuerySchema = z
  .object({
    from: isoDateTime("from"),
    /** Exclusive. */
    to: isoDateTime("to"),
    outcome: z.nativeEnum(AuditOutcome).optional(),
    action: text(1, 100).optional(),
    resourceType: text(1, 100).optional(),
    actorId: uuid("actorId").optional(),
  })
  .superRefine((q, ctx) => {
    const span = Date.parse(q.to) - Date.parse(q.from);
    if (span <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "to must be after from",
      });
    } else if (span > MAX_EXPORT_DAYS * 24 * 3600_000) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: `At most ${MAX_EXPORT_DAYS} days per export`,
      });
    }
  });
export type AuditExportQuery = z.infer<typeof auditExportQuerySchema>;

export const AUDIT_CSV_COLUMNS = [
  "timestamp",
  "id",
  "action",
  "outcome",
  "actorId",
  "actorRole",
  "resourceType",
  "resourceId",
  "ipAddress",
  "userAgent",
  "correlationId",
  "metadata",
] as const;

/**
 * One CSV field. Text a spreadsheet would run as a formula (starting with
 * = + - @ or a tab) gets a leading apostrophe, and quotes, commas and line
 * breaks are quoted (RFC 4180).
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s =
    typeof value === "string"
      ? value
      : value instanceof Date
        ? value.toISOString()
        : JSON.stringify(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

interface AuditRow {
  id: string;
  timestamp: Date;
  /** Full precision (microseconds), for the next page's cursor. */
  cursor: string;
  action: string;
  outcome: string;
  actorId: string | null;
  actorRole: string | null;
  resourceType: string;
  resourceId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  correlationId: string | null;
  metadata: unknown;
}

/**
 * The export, a batch of lines at a time, oldest first. Pages by
 * (timestamp, id) at full precision, so no row is skipped or repeated even
 * when many share a millisecond. Stops when the consumer stops (a client
 * that disconnects ends the generator).
 */
export async function* auditCsv(
  q: AuditExportQuery,
  opts: { onBatch?: (rows: number) => void } = {},
): AsyncGenerator<string> {
  yield `${AUDIT_CSV_COLUMNS.join(",")}\r\n`;
  const filters = [
    Prisma.sql`"timestamp" >= ${new Date(q.from)}`,
    Prisma.sql`"timestamp" < ${new Date(q.to)}`,
    ...(q.outcome ? [Prisma.sql`outcome = ${q.outcome}::"AuditOutcome"`] : []),
    ...(q.action ? [Prisma.sql`action = ${q.action}`] : []),
    ...(q.resourceType ? [Prisma.sql`"resourceType" = ${q.resourceType}`] : []),
    ...(q.actorId ? [Prisma.sql`"actorId" = ${q.actorId}::uuid`] : []),
  ];
  let after: { ts: string; id: string } | null = null;
  for (;;) {
    const page = after
      ? [
          ...filters,
          Prisma.sql`("timestamp", id) > (${after.ts}::timestamptz, ${after.id}::uuid)`,
        ]
      : filters;
    const rows: AuditRow[] = await prisma.$queryRaw<AuditRow[]>`
      SELECT id, "timestamp", "timestamp"::text AS cursor, action,
             outcome::text AS outcome, "actorId", "actorRole", "resourceType",
             "resourceId", "ipAddress", "userAgent", "correlationId", metadata
      FROM audit_logs
      WHERE ${Prisma.join(page, " AND ")}
      ORDER BY "timestamp", id
      LIMIT ${EXPORT_BATCH}::int`;
    opts.onBatch?.(rows.length);
    if (rows.length === 0) return;
    yield rows
      .map(
        (r) =>
          `${[
            r.timestamp,
            r.id,
            r.action,
            r.outcome,
            r.actorId,
            r.actorRole,
            r.resourceType,
            r.resourceId,
            r.ipAddress,
            r.userAgent,
            r.correlationId,
            r.metadata,
          ]
            .map(csvCell)
            .join(",")}\r\n`,
      )
      .join("");
    if (rows.length < EXPORT_BATCH) return;
    const last = rows[rows.length - 1]!;
    after = { ts: last.cursor, id: last.id };
  }
}
