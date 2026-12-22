/**
 * Refunds (Phase 12). A refund is first a row, written in the transaction
 * that decided it, and then a request to the provider, made by the worker.
 * The row's id is the provider's idempotency key, so sending it again (a
 * retry, two workers, the sweep) never refunds twice. The provider's webhook
 * settles it.
 */
import {
  AuditOutcome,
  PaymentStatus,
  Prisma,
  RefundCause,
  RefundStatus,
  UserRole,
  type Refund,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { getJobQueue } from "../../infrastructure/jobs/job-queue.js";
import { ProviderRejectedError } from "../../infrastructure/payments/payment-provider.js";
import { getPaymentProvider } from "../../infrastructure/payments/provider-registry.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  NotFoundError,
  PaymentNotRefundableError,
  UnprocessableEntityError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";
import { fundsOf, toMinor } from "./funds.js";
import { ledgerService } from "./ledger.service.js";
import {
  lockPayment,
  restatePayment,
  type LockedPayment,
  type Tx,
} from "./locked-payment.js";
import type { WebhookOutcome } from "./payment-state.js";

/** Sends the refund to the provider soon; the sweep does it if this is lost. */
export async function queueRefund(refundId: string): Promise<void> {
  try {
    await getJobQueue().enqueue(
      "payments.refund",
      { refundId },
      { jobId: `refund.${refundId}` },
    );
  } catch (err) {
    logger.error({ err, refundId }, "Could not queue a refund; the sweep will");
  }
}

type Settlement = typeof RefundStatus.PROCESSED | typeof RefundStatus.FAILED;

export class RefundsService {
  /**
   * Records a refund of everything that can still go back, for a booking that
   * ended. The payment must be locked. Null when nothing can.
   */
  async openRemaining(
    tx: Tx,
    payment: LockedPayment,
    cause: RefundCause,
    reason: string,
  ): Promise<Refund | null> {
    const { available } = fundsOf(payment);
    if (available.lessThanOrEqualTo(0)) return null;
    return tx.refund.create({
      data: { paymentId: payment.id, amount: available, cause, reason },
    });
  }

  /** An administrator's refund: part of the payment, or all that is left. */
  async request(
    adminId: string,
    paymentId: string,
    input: { amount?: number; reason: string },
    idempotencyKey: string,
    meta: RequestMeta = {},
  ): Promise<Refund> {
    const key = `${adminId}:${idempotencyKey}`;
    const { refund, created } = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        const payment = await lockPayment(tx, paymentId);
        if (!payment) throw new NotFoundError("Payment", paymentId);

        const wanted =
          input.amount === undefined
            ? undefined
            : new Prisma.Decimal(input.amount.toFixed(2));
        // The HTTP layer replays a repeated request; this also covers one
        // whose first reply was never stored (a crash, or a day later).
        const earlier = await tx.refund.findUnique({
          where: { idempotencyKey: key },
        });
        if (earlier) {
          if (
            earlier.paymentId !== paymentId ||
            (wanted && !earlier.amount.equals(wanted))
          ) {
            throw new UnprocessableEntityError(
              "This Idempotency-Key was used for another refund",
            );
          }
          return { refund: earlier, created: false };
        }

        if (
          payment.status !== PaymentStatus.SUCCESS &&
          payment.status !== PaymentStatus.REFUND_PENDING
        ) {
          throw new PaymentNotRefundableError(
            `This payment is ${payment.status}; there is nothing to refund`,
          );
        }
        const funds = fundsOf(payment);
        if (funds.available.lessThanOrEqualTo(0)) {
          throw new PaymentNotRefundableError(
            funds.disputed.greaterThan(0)
              ? "The rest of this payment is under dispute; wait for the bank's decision"
              : "All of this payment has been refunded or is being refunded",
          );
        }
        const amount = wanted ?? funds.available;
        if (amount.greaterThan(funds.available)) {
          throw new ValidationError(
            `At most ${funds.available.toFixed(2)} of this payment can be refunded`,
            { available: funds.available.toFixed(2) },
          );
        }
        const row = await tx.refund.create({
          data: {
            paymentId,
            amount,
            cause: RefundCause.ADMIN,
            reason: input.reason,
            requestedById: adminId,
            idempotencyKey: key,
          },
        });
        await restatePayment(tx, paymentId);
        return { refund: row, created: true };
      }, TX_LIMITS),
    );
    if (created) {
      await auditService.record({
        actorId: adminId,
        actorRole: UserRole.ADMIN,
        action: "PAYMENT_REFUND_REQUESTED",
        resourceType: "Payment",
        resourceId: paymentId,
        outcome: AuditOutcome.SUCCESS,
        ...meta,
        metadata: {
          refundId: refund.id,
          amount: refund.amount.toFixed(2),
          reason: refund.reason,
        },
      });
      await queueRefund(refund.id);
    }
    return refund;
  }

  /**
   * Sends a refund to the provider (worker). Throws when the provider can't
   * be reached, so the job is retried; a refusal settles it as FAILED.
   */
  async submit(refundId: string): Promise<"sent" | "failed" | "skipped"> {
    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: { payment: true },
    });
    if (
      !refund ||
      refund.status !== RefundStatus.PENDING ||
      refund.providerRefundId
    ) {
      return "skipped";
    }
    const { payment } = refund;
    let outcome;
    try {
      if (!payment.transactionId) {
        throw new ProviderRejectedError(
          "The payment has no provider transaction to refund",
        );
      }
      outcome = await getPaymentProvider(payment.provider).refund({
        refundId,
        transactionId: payment.transactionId,
        amountMinor: toMinor(refund.amount),
        currency: payment.currency,
      });
    } catch (err) {
      if (!(err instanceof ProviderRejectedError)) throw err;
      await this.settle(refund, RefundStatus.FAILED, {
        failureReason: err.message,
      });
      return "failed";
    }
    // Its webhook may have come first and settled it already.
    await prisma.refund.updateMany({
      where: { id: refundId, providerRefundId: null },
      data: { providerRefundId: outcome.providerRefundId },
    });
    if (outcome.status === "pending") return "sent";
    await this.settle(
      refund,
      outcome.status === "processed"
        ? RefundStatus.PROCESSED
        : RefundStatus.FAILED,
    );
    return outcome.status === "processed" ? "sent" : "failed";
  }

  /** Asks how a sent refund is doing, for one whose webhook never came. */
  async check(refundId: string): Promise<"settled" | "pending"> {
    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: { payment: { select: { provider: true, transactionId: true } } },
    });
    if (
      !refund?.providerRefundId ||
      !refund.payment.transactionId ||
      refund.status !== RefundStatus.PENDING
    ) {
      return "settled";
    }
    const status = await getPaymentProvider(
      refund.payment.provider,
    ).refundStatus({
      providerRefundId: refund.providerRefundId,
      transactionId: refund.payment.transactionId,
    });
    if (status === "pending") return "pending";
    await this.settle(
      refund,
      status === "processed" ? RefundStatus.PROCESSED : RefundStatus.FAILED,
    );
    return "settled";
  }

  /** Settles a refund on the provider's direct answer. */
  private async settle(
    refund: Refund,
    status: Settlement,
    details: { failureReason?: string } = {},
  ): Promise<void> {
    const result = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await lockPayment(tx, refund.paymentId);
        return this.settleLocked(tx, refund.id, status, details);
      }, TX_LIMITS),
    );
    if (result === "IDEMPOTENT_IGNORE" || result === "OUT_OF_ORDER") return;
    const processed = status === RefundStatus.PROCESSED;
    await auditService.record({
      actorRole: "SYSTEM",
      action: processed ? "PAYMENT_REFUNDED" : "PAYMENT_REFUND_FAILED",
      resourceType: "Payment",
      resourceId: refund.paymentId,
      outcome: processed ? AuditOutcome.SUCCESS : AuditOutcome.FAILURE,
      metadata: {
        refundId: refund.id,
        amount: refund.amount.toFixed(2),
        ...details,
      },
    });
    if (!processed) {
      this.reportFailure(refund.id, refund.paymentId, details.failureReason);
    }
  }

  /** Nothing retries a refused refund: a person has to know. */
  reportFailure(refundId: string, paymentId: string, reason?: string): void {
    logger.error(
      { refundId, paymentId, reason },
      "A refund failed and needs an administrator",
    );
  }

  /**
   * Applies the provider's answer to a refund. The payment must be locked.
   * Only a PENDING refund changes; the same answer twice is ignored.
   */
  async settleLocked(
    tx: Tx,
    refundId: string,
    status: Settlement,
    details: { providerRefundId?: string; failureReason?: string } = {},
  ): Promise<WebhookOutcome> {
    const refund = await tx.refund.findUniqueOrThrow({
      where: { id: refundId },
    });
    if (refund.status === status) return "IDEMPOTENT_IGNORE";
    if (refund.status !== RefundStatus.PENDING) return "OUT_OF_ORDER";
    const processed = status === RefundStatus.PROCESSED;
    await tx.refund.update({
      where: { id: refundId },
      data: {
        status,
        settledAt: new Date(),
        // Undefined leaves the id the provider gave when it was sent.
        providerRefundId: details.providerRefundId,
        failureReason: processed
          ? null
          : (details.failureReason ?? "The provider gave no reason").slice(
              0,
              500,
            ),
      },
    });
    if (processed) {
      const { amount, refundedAmount } = await tx.payment.findUniqueOrThrow({
        where: { id: refund.paymentId },
        select: { amount: true, refundedAmount: true },
      });
      // A dispute lost while this refund was on its way returned the same
      // money: the books stop at the price, and someone has to know.
      const counted = Prisma.Decimal.min(
        refund.amount,
        amount.minus(refundedAmount),
      );
      if (counted.lessThan(refund.amount)) {
        logger.error(
          { refundId, paymentId: refund.paymentId },
          "More went back to the patient than they paid",
        );
      }
      await tx.payment.update({
        where: { id: refund.paymentId },
        data: { refundedAmount: { increment: counted } },
      });
      await ledgerService.reverse(tx, refund.paymentId, counted, { refundId });
    }
    await restatePayment(tx, refund.paymentId);
    return processed ? "REFUND_PROCESSED" : "REFUND_FAILED";
  }

  /**
   * A refund event from the provider, matched to our refund: by our own id,
   * by the provider's, or as the one refund still waiting to be matched. One
   * made at the provider directly is recorded if we owed exactly that.
   */
  async applyEvent(
    tx: Tx,
    payment: LockedPayment,
    event: {
      type: "refund.processed" | "refund.failed";
      refundId?: string;
      providerRefundId: string;
      amount: string;
      currency: string;
      failureReason?: string;
    },
  ): Promise<{ outcome: WebhookOutcome; refundId?: string }> {
    const amount = new Prisma.Decimal(event.amount);
    const fits = (expected: Prisma.Decimal) =>
      amount.equals(expected) && event.currency === payment.currency;
    const unsent = payment.refunds.filter(
      (r) => r.status === RefundStatus.PENDING && !r.providerRefundId,
    );
    const refund =
      payment.refunds.find((r) => r.id === event.refundId) ??
      payment.refunds.find(
        (r) => r.providerRefundId === event.providerRefundId,
      ) ??
      (event.refundId === undefined && unsent.length === 1
        ? unsent[0]
        : undefined);
    if (refund) {
      if (!fits(refund.amount)) return { outcome: "AMOUNT_MISMATCH" };
      const outcome = await this.settleLocked(
        tx,
        refund.id,
        event.type === "refund.processed"
          ? RefundStatus.PROCESSED
          : RefundStatus.FAILED,
        event,
      );
      return { outcome, refundId: refund.id };
    }

    if (payment.status === PaymentStatus.REFUNDED) {
      return { outcome: "IDEMPOTENT_IGNORE" };
    }
    if (
      payment.status !== PaymentStatus.REFUND_PENDING ||
      event.type !== "refund.processed"
    ) {
      return { outcome: "OUT_OF_ORDER" };
    }
    if (!fits(fundsOf(payment).available)) {
      return { outcome: "AMOUNT_MISMATCH" };
    }
    const recorded = await tx.refund.create({
      data: {
        paymentId: payment.id,
        amount,
        cause: RefundCause.CANCELLATION,
        reason: "Refunded at the payment provider",
      },
    });
    const outcome = await this.settleLocked(
      tx,
      recorded.id,
      RefundStatus.PROCESSED,
      event,
    );
    return { outcome, refundId: recorded.id };
  }
}

export const refundsService = new RefundsService();
