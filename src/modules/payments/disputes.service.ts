/**
 * Disputes, also called chargebacks (Phase 12): the patient's bank asks for
 * the money back. While it is undecided the amount can't be refunded as well;
 * a lost dispute counts as money returned.
 */
import {
  AuditOutcome,
  ConsultationStatus,
  DisputeStatus,
  Prisma,
  RefundCause,
  UserRole,
  type Dispute,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import {
  InvalidStateTransitionError,
  NotFoundError,
  PaymentNotRefundableError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";
import { fundsOf, isUndecided, PAID_STATUSES } from "./funds.js";
import { ledgerService } from "./ledger.service.js";
import {
  lockPayment,
  rereadPayment,
  restatePayment,
  type LockedPayment,
  type Tx,
} from "./locked-payment.js";
import type { WebhookOutcome } from "./payment-state.js";
import { queueRefund, refundsService } from "./refunds.service.js";

const D = DisputeStatus;
export const DISPUTE_TRANSITIONS: Readonly<
  Record<DisputeStatus, readonly DisputeStatus[]>
> = {
  [D.OPEN]: [D.UNDER_REVIEW, D.WON, D.LOST, D.CLOSED],
  // The bank may ask for more evidence.
  [D.UNDER_REVIEW]: [D.OPEN, D.WON, D.LOST, D.CLOSED],
  [D.WON]: [],
  [D.LOST]: [],
  [D.CLOSED]: [],
};

export interface DisputeChange {
  outcome: WebhookOutcome;
  /** A refund the decision made possible. */
  refundId?: string;
}

export class DisputesService {
  /** Applies a status. The payment must be locked and up to date. */
  private async moveLocked(
    tx: Tx,
    payment: LockedPayment,
    dispute: Dispute,
    status: DisputeStatus,
    data: { note?: string; respondBy?: Date } = {},
  ): Promise<{ dispute: Dispute; refundId?: string }> {
    const decided = !isUndecided(status);
    const updated = await tx.dispute.update({
      where: { id: dispute.id },
      data: { status, resolvedAt: decided ? new Date() : null, ...data },
    });
    if (status === D.LOST) {
      const taken = Prisma.Decimal.min(
        dispute.amount,
        payment.amount.minus(payment.refundedAmount),
      );
      await tx.payment.update({
        where: { id: payment.id },
        data: { refundedAmount: { increment: taken } },
      });
      await ledgerService.reverse(tx, payment.id, taken, {
        disputeId: dispute.id,
      });
    }
    // The booking was cancelled meanwhile: what the dispute held is owed now.
    let refundId: string | undefined;
    if (
      decided &&
      payment.consultation.status === ConsultationStatus.CANCELLED
    ) {
      const refund = await refundsService.openRemaining(
        tx,
        await rereadPayment(tx, payment.id),
        RefundCause.CANCELLATION,
        "Booking cancelled",
      );
      refundId = refund?.id;
    }
    await restatePayment(tx, payment.id);
    return { dispute: updated, refundId };
  }

  /** What the provider reports. The payment must be locked. */
  async applyEvent(
    tx: Tx,
    payment: LockedPayment,
    event: {
      providerDisputeId: string;
      status: DisputeStatus;
      amount: string;
      currency: string;
      reason: string;
      respondBy?: Date;
    },
  ): Promise<DisputeChange> {
    if (!PAID_STATUSES.includes(payment.status)) {
      return { outcome: "OUT_OF_ORDER" };
    }
    const amount = new Prisma.Decimal(event.amount);
    const known = payment.disputes.find(
      (d) => d.providerDisputeId === event.providerDisputeId,
    );
    if (
      event.currency !== payment.currency ||
      amount.lessThanOrEqualTo(0) ||
      amount.greaterThan(payment.amount) ||
      (known && !amount.equals(known.amount))
    ) {
      return { outcome: "AMOUNT_MISMATCH" };
    }
    if (known) {
      const same = known.status === event.status;
      if (same && !isUndecided(known.status)) {
        return { outcome: "IDEMPOTENT_IGNORE" };
      }
      if (!same && !DISPUTE_TRANSITIONS[known.status].includes(event.status)) {
        return { outcome: "OUT_OF_ORDER" };
      }
    }
    const dispute =
      known ??
      (await tx.dispute.create({
        data: {
          paymentId: payment.id,
          providerDisputeId: event.providerDisputeId,
          amount,
          reason: event.reason,
        },
      }));
    const { refundId } = await this.moveLocked(
      tx,
      payment,
      dispute,
      event.status,
      { respondBy: event.respondBy },
    );
    return { outcome: "DISPUTE_UPDATED", refundId };
  }

  /** One an administrator learned about outside the provider's webhooks. */
  async record(
    adminId: string,
    paymentId: string,
    input: { amount: number; reason: string; respondBy?: string },
    meta: RequestMeta = {},
  ): Promise<Dispute> {
    const dispute = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        const payment = await lockPayment(tx, paymentId);
        if (!payment) throw new NotFoundError("Payment", paymentId);
        if (!PAID_STATUSES.includes(payment.status)) {
          throw new PaymentNotRefundableError(
            `This payment is ${payment.status}; it cannot be disputed`,
          );
        }
        const amount = new Prisma.Decimal(input.amount.toFixed(2));
        const { available } = fundsOf(payment);
        if (amount.greaterThan(available)) {
          throw new ValidationError(
            `Only ${available.toFixed(2)} of this payment is neither refunded nor disputed`,
            { available: available.toFixed(2) },
          );
        }
        return tx.dispute.create({
          data: {
            paymentId,
            amount,
            reason: input.reason,
            respondBy: input.respondBy ? new Date(input.respondBy) : undefined,
          },
        });
      }, TX_LIMITS),
    );
    await this.audit(adminId, "DISPUTE_RECORDED", dispute, meta);
    return dispute;
  }

  /**
   * Moves a dispute on by hand. One that came from the provider is decided by
   * the provider; only its note can be changed here.
   */
  async update(
    adminId: string,
    id: string,
    input: { status?: DisputeStatus; note?: string },
    meta: RequestMeta = {},
  ): Promise<Dispute> {
    const found = await prisma.dispute.findUnique({
      where: { id },
      select: { paymentId: true },
    });
    if (!found) throw new NotFoundError("Dispute", id);
    const { dispute, refundId, from } = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        const payment = (await lockPayment(tx, found.paymentId))!;
        const current = payment.disputes.find((d) => d.id === id)!;
        const from = current.status;
        const to = input.status ?? from;
        if (to === from) {
          const dispute = await tx.dispute.update({
            where: { id },
            data: { note: input.note },
          });
          return { dispute, refundId: undefined, from };
        }
        if (current.providerDisputeId) {
          throw new InvalidStateTransitionError(
            "The payment provider decides this dispute; only its note can be changed",
          );
        }
        if (!DISPUTE_TRANSITIONS[from].includes(to)) {
          throw new InvalidStateTransitionError(
            `A dispute cannot go from ${from} to ${to}`,
          );
        }
        const moved = await this.moveLocked(tx, payment, current, to, {
          note: input.note,
        });
        return { dispute: moved.dispute, refundId: moved.refundId, from };
      }, TX_LIMITS),
    );
    await this.audit(adminId, "DISPUTE_UPDATED", dispute, meta, { from });
    if (refundId) await queueRefund(refundId);
    return dispute;
  }

  async list(q: {
    page: number;
    limit: number;
    status?: DisputeStatus;
    paymentId?: string;
  }) {
    const where = { status: q.status, paymentId: q.paymentId };
    const [items, total] = await prisma.$transaction(
      [
        prisma.dispute.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
        }),
        prisma.dispute.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total };
  }

  private audit(
    adminId: string,
    action: string,
    dispute: Dispute,
    meta: RequestMeta,
    extra: Record<string, unknown> = {},
  ) {
    return auditService.record({
      actorId: adminId,
      actorRole: UserRole.ADMIN,
      action,
      resourceType: "Dispute",
      resourceId: dispute.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: {
        paymentId: dispute.paymentId,
        amount: dispute.amount.toFixed(2),
        status: dispute.status,
        ...extra,
      },
    });
  }
}

export const disputesService = new DisputesService();
