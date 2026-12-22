import { Prisma } from "@prisma/client";

/**
 * Transaction options for reads that must agree with each other: a page and
 * its count, or the figures of a dashboard (Phase 8, P8-01).
 *
 * Prisma loads an `include` with a second query. Outside a snapshot, a row
 * deleted between the two makes a required relation null and the request
 * fails ("Inconsistent query result"), and a count taken a moment later can
 * disagree with the page. REPEATABLE READ gives every query of the
 * transaction the same snapshot; read-only work cannot hit a serialization
 * failure under it.
 */
export const SNAPSHOT_READ = {
  isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
} as const;
