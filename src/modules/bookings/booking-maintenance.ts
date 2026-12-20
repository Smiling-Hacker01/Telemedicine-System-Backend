import { Prisma } from "@prisma/client";
import { invalidateSearchCache } from "../search/search-cache.js";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import { purgeExpiredIdempotencyRecords } from "../../shared/middleware/idempotency.middleware.js";
import {
  consultationLifecycle,
  EXPIRY_REASON,
  type CancelOutcome,
} from "../consultations/consultation-lifecycle.service.js";

export interface MaintenanceResult {
  expired: number;
  skipped: number;
  purgedIdempotencyRecords: number;
}

/**
 * Cancels unpaid bookings whose payment hold has passed and frees their slots
 * (QA-20). Safe to run in several processes at once: each booking is handled
 * in its own short transaction that takes the slot lock with SKIP LOCKED
 * (a slot someone else is working on is left for the next run) and then
 * re-checks the booking under its own lock, so a payment that lands just
 * before expiry wins.
 */
export async function expireUnpaidBookings(
  now = new Date(),
  opts: {
    batchSize?: number;
    /** Restrict the run to these bookings. */ onlyIds?: string[];
  } = {},
): Promise<{ expired: number; skipped: number }> {
  const batchSize = opts.batchSize ?? 200;
  const scope = opts.onlyIds
    ? Prisma.sql`AND id = ANY(${opts.onlyIds}::uuid[])`
    : Prisma.empty;
  const candidates = await prisma.$queryRaw<
    Array<{ id: string; slotId: string }>
  >`
    SELECT id, "slotId"
    FROM consultations
    WHERE status = 'PENDING_PAYMENT'
      AND COALESCE("paymentDueAt",
                   "createdAt" + (${env.PAYMENT_HOLD_MINUTES}::int * interval '1 minute'))
          <= ${now}::timestamptz
      ${scope}
    ORDER BY "createdAt"
    LIMIT ${batchSize}::int`;

  let expired = 0;
  let skipped = 0;
  for (const c of candidates) {
    let outcome: CancelOutcome | null = null;
    try {
      outcome = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          if (!(await consultationLifecycle.lockSlot(tx, c.slotId, true))) {
            return null; // slot busy (or gone): try again next run
          }
          return consultationLifecycle.expireLocked(tx, c.id, now);
        }, TX_LIMITS),
      );
    } catch (err) {
      logger.error(
        { err, consultationId: c.id },
        "Failed to expire unpaid booking",
      );
    }
    if (!outcome) {
      skipped++;
      continue;
    }
    expired++;
    await consultationLifecycle.auditCancellation(
      outcome,
      { userId: null, role: "SYSTEM" },
      EXPIRY_REASON,
    );
  }
  if (expired > 0) await invalidateSearchCache("unpaid bookings expired");
  return { expired, skipped };
}

export async function runBookingMaintenance(
  now = new Date(),
): Promise<MaintenanceResult> {
  const { expired, skipped } = await expireUnpaidBookings(now);
  const purgedIdempotencyRecords = await purgeExpiredIdempotencyRecords(now);
  if (expired > 0 || purgedIdempotencyRecords > 0) {
    logger.info(
      { expired, skipped, purgedIdempotencyRecords },
      "Booking maintenance run",
    );
  }
  return { expired, skipped, purgedIdempotencyRecords };
}

/**
 * Runs maintenance every `intervalSec` seconds (0 disables it). Runs never
 * overlap. Returns a stop function that waits for a run in progress.
 */
export function startBookingMaintenance(
  intervalSec = env.BOOKING_MAINTENANCE_INTERVAL_SEC,
): () => Promise<void> {
  if (intervalSec <= 0) {
    logger.info("Booking maintenance disabled (interval 0)");
    return async () => {};
  }
  let current: Promise<unknown> | null = null;
  const tick = () => {
    if (current) return;
    current = runBookingMaintenance()
      .catch((err) => logger.error({ err }, "Booking maintenance failed"))
      .finally(() => {
        current = null;
      });
  };
  const timer = setInterval(tick, intervalSec * 1000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    if (current) await current;
  };
}
