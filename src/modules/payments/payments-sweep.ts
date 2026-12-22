/**
 * Finishes money work whose job was lost (Phase 12): refunds that were never
 * sent to the provider or never answered, and invoices that were never made. Everything it does
 * is safe to do twice, so it may run next to the jobs themselves.
 */
import { PaymentStatus, RefundStatus } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { invoicesService } from "./invoices.service.js";
import { refundsService } from "./refunds.service.js";

/** Long enough for the job itself to have had its turn. */
export const SWEEP_GRACE_MS = 2 * 60_000;
/** Providers retry a webhook for about a day; after that we ask. */
export const REFUND_CHECK_AFTER_MS = 24 * 3600_000;

export interface SweepResult {
  refunds: number;
  /** Sent long ago without an answer; their status was asked for. */
  checked: number;
  invoices: number;
  failed: number;
}

export async function sweepPayments(
  now = new Date(),
  opts: {
    batchSize?: number;
    /** Restrict the run to these payments. */
    onlyPaymentIds?: string[];
  } = {},
): Promise<SweepResult> {
  const before = new Date(now.getTime() - SWEEP_GRACE_MS);
  const take = opts.batchSize ?? 100;
  const id = opts.onlyPaymentIds ? { in: opts.onlyPaymentIds } : undefined;

  const refunds = await prisma.refund.findMany({
    where: {
      paymentId: id,
      status: RefundStatus.PENDING,
      providerRefundId: null,
      createdAt: { lt: before },
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take,
  });
  const silent = await prisma.refund.findMany({
    where: {
      paymentId: id,
      status: RefundStatus.PENDING,
      providerRefundId: { not: null },
      createdAt: { lt: new Date(now.getTime() - REFUND_CHECK_AFTER_MS) },
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take,
  });
  const payments = await prisma.payment.findMany({
    where: {
      id,
      OR: [
        {
          status: PaymentStatus.SUCCESS,
          paidAt: { lt: before },
          invoice: { is: null },
        },
        { invoice: { is: { objectKey: null, createdAt: { lt: before } } } },
      ],
    },
    select: { id: true },
    orderBy: { paidAt: "asc" },
    take,
  });

  const result: SweepResult = {
    refunds: 0,
    checked: 0,
    invoices: 0,
    failed: 0,
  };
  const attempt = async (
    kind: "refunds" | "checked" | "invoices",
    id: string,
    work: () => Promise<unknown>,
  ) => {
    try {
      await work();
      result[kind] += 1;
    } catch (err) {
      result.failed += 1;
      logger.error({ err, id, kind }, "Payment sweep could not finish an item");
    }
  };
  for (const r of refunds) {
    await attempt("refunds", r.id, () => refundsService.submit(r.id));
  }
  for (const r of silent) {
    await attempt("checked", r.id, () => refundsService.check(r.id));
  }
  for (const p of payments) {
    await attempt("invoices", p.id, () => invoicesService.issue(p.id));
  }
  if (refunds.length + silent.length + payments.length > 0) {
    logger.info(result, "Payment sweep");
  }
  return result;
}
