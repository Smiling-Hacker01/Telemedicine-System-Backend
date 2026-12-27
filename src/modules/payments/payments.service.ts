import crypto from "crypto";
import {
  AuditOutcome,
  ConsultationStatus,
  PaymentStatus,
  Prisma,
  RefundCause,
  RefundStatus,
  UserRole,
  type Payment,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { auditService } from "../../shared/security/audit.service.js";
import { paymentTransactionsCounter } from "../../infrastructure/observability/metrics.js";
import {
  type CheckoutOrder,
  type EventTarget,
  type ProviderEvent,
  type WebhookHeaders,
} from "../../infrastructure/payments/payment-provider.js";
import { getPaymentProvider } from "../../infrastructure/payments/provider-registry.js";
import {
  AppError,
  ConcurrencyConflictError,
  ForbiddenError,
  InvalidStateTransitionError,
  MalformedBodyError,
  NotFoundError,
  PaymentHoldExpiredError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import {
  isTransientDatabaseError,
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import {
  consultationLifecycle,
  isPaymentHoldExpired,
  paymentDeadline,
  type RequestMeta,
} from "../consultations/consultation-lifecycle.service.js";
import { disputesService } from "./disputes.service.js";
import { toMinor } from "./funds.js";
import { queueInvoice } from "./invoices.service.js";
import { ledgerService } from "./ledger.service.js";
import {
  lockPayment,
  rereadPayment,
  type LockedPayment,
  type Tx,
} from "./locked-payment.js";
import { decideWebhookEffect, type WebhookOutcome } from "./payment-state.js";
import type { SandboxCompleteInput } from "./payments.schemas.js";
import { queueRefund, refundsService } from "./refunds.service.js";
import { notificationsService } from "../notifications/notifications.service.js";
import { signWebhookPayload } from "../../infrastructure/payments/webhook-signature.js";

type RequestingUser = { userId: string; role: UserRole };
type PaymentEvent = Exclude<ProviderEvent, { type: "unhandled" }>;

export interface WebhookResult {
  status: WebhookOutcome;
}

/** What applying an event leads to, once it is committed. */
interface Applied {
  outcome: WebhookOutcome;
  /** A refund to send to the provider. */
  sendRefundId?: string;
  invoiceDue?: boolean;
  /** The payment confirmed its booking (PENDING_PAYMENT to SCHEDULED). */
  scheduled?: boolean;
  /** The refund the event was about. */
  refundId?: string;
}

/** Audit action and outcome for each webhook result (none = log only). */
const WEBHOOK_AUDIT: Partial<
  Record<WebhookOutcome, { action: string; outcome: AuditOutcome }>
> = {
  PAYMENT_SUCCESS: {
    action: "PAYMENT_SUCCEEDED",
    outcome: AuditOutcome.SUCCESS,
  },
  PAYMENT_FAILED: { action: "PAYMENT_FAILED", outcome: AuditOutcome.FAILURE },
  REFUND_PENDING: {
    action: "PAYMENT_SUCCEEDED_AFTER_CANCELLATION",
    outcome: AuditOutcome.SUCCESS,
  },
  REFUND_PROCESSED: {
    action: "PAYMENT_REFUNDED",
    outcome: AuditOutcome.SUCCESS,
  },
  REFUND_FAILED: {
    action: "PAYMENT_REFUND_FAILED",
    outcome: AuditOutcome.FAILURE,
  },
  DISPUTE_UPDATED: {
    action: "PAYMENT_DISPUTE_UPDATED",
    outcome: AuditOutcome.SUCCESS,
  },
  AMOUNT_MISMATCH: {
    action: "PAYMENT_AMOUNT_MISMATCH",
    outcome: AuditOutcome.FAILURE,
  },
  OUT_OF_ORDER: {
    action: "PAYMENT_EVENT_OUT_OF_ORDER",
    outcome: AuditOutcome.FAILURE,
  },
  DUPLICATE_TRANSACTION: {
    action: "PAYMENT_DUPLICATE_TRANSACTION",
    outcome: AuditOutcome.FAILURE,
  },
  PAYMENT_NOT_FOUND: {
    action: "PAYMENT_EVENT_UNKNOWN_PAYMENT",
    outcome: AuditOutcome.FAILURE,
  },
};

function metadataObject(
  value: Prisma.JsonValue | null,
): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

export function publicPayment(p: Payment) {
  const meta = metadataObject(p.metadata);
  return {
    paymentId: p.id,
    consultationId: p.consultationId,
    status: p.status,
    amount: p.amount.toFixed(2),
    refundedAmount: p.refundedAmount.toFixed(2),
    currency: p.currency,
    provider: p.provider,
    transactionId: p.transactionId,
    failureReason:
      typeof meta.failureReason === "string" ? meta.failureReason : null,
    paidAt: p.paidAt,
    updatedAt: p.updatedAt,
  };
}

/** A payment in a list, for its patient or an administrator. */
export const paymentRecordInclude = {
  refunds: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  disputes: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  invoice: { select: { number: true } },
  consultation: {
    select: {
      bookingReference: true,
      status: true,
      scheduledStartTime: true,
      patientId: true,
      doctor: {
        select: {
          id: true,
          user: {
            select: {
              profile: { select: { firstName: true, lastName: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.PaymentInclude;

export type PaymentRecord = Prisma.PaymentGetPayload<{
  include: typeof paymentRecordInclude;
}>;

export class PaymentsService {
  /**
   * Starts (or resumes) checkout for the patient's own unpaid booking
   * (QA-38). Moves the payment to PENDING; calling it again returns the same
   * intent.
   */
  async initiatePayment(
    consultationId: string,
    user: RequestingUser,
    meta: RequestMeta = {},
  ) {
    const c = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: { payment: true },
    });
    if (!c) throw new NotFoundError("Consultation", consultationId);
    if (c.patientId !== user.userId) {
      throw new ForbiddenError("You can only pay for your own bookings");
    }
    if (c.status !== ConsultationStatus.PENDING_PAYMENT) {
      throw new InvalidStateTransitionError(
        `This booking is ${c.status} and does not need payment`,
      );
    }
    if (isPaymentHoldExpired(c, new Date()))
      throw new PaymentHoldExpiredError();
    if (!c.payment) throw new NotFoundError("Payment for consultation", c.id);

    let payment = c.payment;
    let started = false;
    if (
      payment.status === PaymentStatus.INITIATED ||
      payment.status === PaymentStatus.FAILED
    ) {
      const { count } = await prisma.payment.updateMany({
        where: { id: payment.id, status: payment.status },
        data: { status: PaymentStatus.PENDING },
      });
      started = count === 1;
      payment = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      });
    }
    if (payment.status !== PaymentStatus.PENDING) {
      throw new InvalidStateTransitionError(
        `This booking's payment is ${payment.status}`,
      );
    }
    const checkout = await this.checkoutFor(payment);

    if (started) {
      await auditService.record({
        actorId: user.userId,
        actorRole: user.role,
        action: "PAYMENT_INITIATED",
        resourceType: "Payment",
        resourceId: payment.id,
        outcome: AuditOutcome.SUCCESS,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        correlationId: meta.correlationId,
        metadata: {
          consultationId: c.id,
          retry: c.payment.status === PaymentStatus.FAILED,
        },
      });
    }

    return {
      ...publicPayment(payment),
      provider: checkout.provider,
      bookingReference: c.bookingReference,
      payBy: paymentDeadline(c),
      checkout,
      ...(sandboxEnabled()
        ? {
            sandboxCompleteUrl: `/api/v1/payments/sandbox/${payment.id}/complete`,
          }
        : {}),
    };
  }

  /**
   * The provider's order for this payment, made once and reused by every
   * later attempt (an order can be paid only once). A payment started with
   * another provider gets an order from the current one.
   */
  private async checkoutFor(payment: Payment): Promise<CheckoutOrder> {
    const provider = getPaymentProvider();
    const price = {
      amountMinor: toMinor(payment.amount),
      currency: payment.currency,
    };
    if (payment.provider === provider.name && payment.providerReference) {
      return provider.checkout(payment.providerReference, price);
    }
    let order: CheckoutOrder;
    try {
      order = await provider.createOrder({
        paymentId: payment.id,
        consultationId: payment.consultationId,
        ...price,
      });
    } catch (err) {
      logger.error(
        { err, paymentId: payment.id },
        "The payment provider did not create an order",
      );
      throw new ServiceUnavailableError(
        "Payments are unavailable right now. Try again in a moment.",
      );
    }
    const { count } = await prisma.payment.updateMany({
      where: { id: payment.id, providerReference: payment.providerReference },
      data: { provider: provider.name, providerReference: order.orderId },
    });
    if (count === 1) return order;
    // A parallel request stored its order first: everyone pays that one.
    const { providerReference } = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      select: { providerReference: true },
    });
    return provider.checkout(providerReference!, price);
  }

  /** Payment status for the patient, the assigned doctor or an admin (QA-08). */
  async getPaymentForConsultation(
    consultationId: string,
    user: RequestingUser,
  ) {
    const c = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: { payment: true, doctor: { select: { userId: true } } },
    });
    if (!c) throw new NotFoundError("Consultation", consultationId);
    const allowed =
      user.role === UserRole.ADMIN ||
      c.patientId === user.userId ||
      c.doctor.userId === user.userId;
    if (!allowed) {
      throw new ForbiddenError(
        "You can only view payments for your own bookings",
      );
    }
    if (!c.payment) throw new NotFoundError("Payment for consultation", c.id);
    return {
      ...publicPayment(c.payment),
      consultationStatus: c.status,
      payBy:
        c.status === ConsultationStatus.PENDING_PAYMENT
          ? paymentDeadline(c)
          : null,
    };
  }

  /** Payments, newest first (Phase 12): a patient's own, or an admin's view. */
  async listPayments(q: {
    page: number;
    limit: number;
    status?: PaymentStatus;
    patientId?: string;
    doctorId?: string;
    from?: string;
    to?: string;
  }): Promise<{ items: PaymentRecord[]; total: number }> {
    const where: Prisma.PaymentWhereInput = {
      status: q.status,
      consultation: { patientId: q.patientId, doctorId: q.doctorId },
      ...(q.from || q.to
        ? {
            createdAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
    const [items, total] = await prisma.$transaction(
      [
        prisma.payment.findMany({
          where,
          include: paymentRecordInclude,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
        }),
        prisma.payment.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total };
  }

  /**
   * Handles a provider webhook. Order matters:
   * 1. verify the signature over the exact raw bytes (QA-22), else 401;
   * 2. parse and validate (QA-05), else 400;
   * 3. record the eventId first in the transaction, so a redelivery is
   *    ignored (QA-41);
   * 4. lock slot -> consultation -> payment (same order as booking and
   *    cancellation) and apply the payment state machine (QA-06, QA-21).
   */
  async processWebhook(
    raw: Buffer | undefined,
    headers: WebhookHeaders,
  ): Promise<WebhookResult> {
    const provider = getPaymentProvider();
    const body = raw ?? Buffer.alloc(0);
    const check = provider.verifyWebhook(body, headers);
    if (!check.ok) {
      logger.warn(
        { reason: check.reason },
        "Rejected payment webhook signature",
      );
      throw new UnauthorizedError(
        check.reason === "missing"
          ? "Missing webhook signature header"
          : "Invalid webhook signature",
      );
    }

    const contentType = headers["content-type"];
    if (!/^application\/json\b/i.test(String(contentType ?? ""))) {
      throw new AppError(
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "Webhook bodies must be application/json",
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(body.toString("utf8"));
    } catch {
      throw new MalformedBodyError();
    }
    const event = provider.parseWebhook(json, body, headers);

    if (event.type === "unhandled") {
      const status = await this.recordStandalone(event, "EVENT_UNHANDLED");
      logger.info(
        { event: event.name, eventId: event.eventId, status },
        "Unhandled payment event",
      );
      return { status };
    }

    const target = await this.findTarget(event.target);
    if (!target) {
      const status = await this.recordStandalone(event, "PAYMENT_NOT_FOUND");
      if (status === "PAYMENT_NOT_FOUND") {
        await this.audit(status, null, event, { ...event.target });
      }
      return { status };
    }

    const result = await withTransactionRetry(
      () =>
        prisma.$transaction(async (tx) => {
          // Lock order slot → consultation → payment, as everywhere else.
          // The event row is inserted only after: its foreign key takes a
          // KEY SHARE lock on the payment, and taking that before the slot
          // deadlocks against a cancellation or the expiry job, which hold
          // the slot and then lock the payment FOR UPDATE.
          await consultationLifecycle.lockSlot(tx, target.consultation.slotId);
          const payment = (await lockPayment(tx, target.id))!;
          if (!(await this.insertEvent(tx, event, target.id, "PROCESSING"))) {
            return null;
          }
          const applied = await this.apply(tx, payment, event);
          await tx.paymentWebhookEvent.update({
            where: { eventId: event.eventId },
            data: { outcome: applied.outcome },
          });
          return {
            ...applied,
            before: {
              previousPaymentStatus: payment.status,
              consultationStatus: payment.consultation.status,
            },
          };
        }, TX_LIMITS),
      {
        onExhausted: (err) =>
          isTransientDatabaseError(err)
            ? err
            : new ConcurrencyConflictError(
                "Webhook could not be applied; retry",
              ),
      },
    );

    if (!result) {
      logger.info(
        { eventId: event.eventId },
        "Duplicate payment webhook ignored",
      );
      return { status: "IDEMPOTENT_IGNORE" };
    }
    paymentTransactionsCounter.inc({
      status: result.outcome,
      provider: target.provider,
    });
    const {
      type: _type,
      eventId: _id,
      name: _name,
      target: _t,
      ...facts
    } = event;
    await this.audit(result.outcome, target.id, event, {
      consultationId: target.consultationId,
      ...facts,
      ...(result.refundId ? { refundId: result.refundId } : {}),
      ...result.before,
    });
    if (result.outcome === "REFUND_FAILED") {
      refundsService.reportFailure(
        result.refundId!,
        target.id,
        event.type === "refund.failed" ? event.failureReason : undefined,
      );
    }
    if (result.sendRefundId) await queueRefund(result.sendRefundId);
    if (result.invoiceDue) {
      await queueInvoice(target.id);
      const paid = { id: target.id, consultationId: target.consultationId };
      if (result.scheduled) await notificationsService.onBookingPaid(paid);
      else
        await notificationsService.queue({
          kind: "payment.receipt",
          paymentId: paid.id,
        });
    }
    return { status: result.outcome };
  }

  private async findTarget(t: EventTarget) {
    const include = {
      consultation: { select: { id: true, slotId: true } },
    } satisfies Prisma.PaymentInclude;
    // The most specific reference decides. A provider payment id is only
    // known to us once it succeeded, so its order comes first.
    const where: Prisma.PaymentWhereUniqueInput | null = t.paymentId
      ? { id: t.paymentId }
      : t.consultationId
        ? { consultationId: t.consultationId }
        : t.orderId
          ? { providerReference: t.orderId }
          : t.transactionId
            ? { transactionId: t.transactionId }
            : null;
    if (!where) return null;
    const payment = await prisma.payment.findUnique({ where, include });
    if (
      payment &&
      t.consultationId &&
      payment.consultationId !== t.consultationId
    ) {
      throw new ValidationError("paymentId and consultationId do not match");
    }
    return payment;
  }

  /** Applies an event to the locked payment. */
  private async apply(
    tx: Tx,
    payment: LockedPayment,
    event: PaymentEvent,
  ): Promise<Applied> {
    switch (event.type) {
      case "refund.processed":
      case "refund.failed":
        return refundsService.applyEvent(tx, payment, event);
      case "dispute.updated": {
        const change = await disputesService.applyEvent(tx, payment, event);
        return { outcome: change.outcome, sendRefundId: change.refundId };
      }
      default:
        return this.applyPayment(tx, payment, event);
    }
  }

  private async applyPayment(
    tx: Tx,
    payment: LockedPayment,
    event: Extract<
      PaymentEvent,
      { type: "payment.succeeded" | "payment.failed" }
    >,
  ): Promise<Applied> {
    const paid = event.type === "payment.succeeded" ? event : null;
    const amountMatches =
      !paid ||
      (new Prisma.Decimal(paid.amount).equals(payment.amount) &&
        paid.currency === payment.currency);
    const effect = decideWebhookEffect({
      event: event.type,
      payment: payment.status,
      consultation: payment.consultation.status,
      amountMatches,
    });
    const taken =
      effect.outcome === "PAYMENT_SUCCESS" ||
      effect.outcome === "REFUND_PENDING";
    if (
      paid &&
      taken &&
      (await tx.payment.findFirst({
        where: {
          transactionId: paid.transactionId,
          NOT: { id: payment.id },
        },
        select: { id: true },
      }))
    ) {
      return { outcome: "DUPLICATE_TRANSACTION" };
    }

    if (effect.paymentStatus) {
      const meta = metadataObject(payment.metadata);
      meta.lastEventId = event.eventId;
      meta.lastEvent = event.name;
      if (event.type === "payment.failed") {
        meta.failureReason = event.failureReason || "Declined";
      } else if (effect.outcome === "AMOUNT_MISMATCH") {
        meta.failureReason = "AMOUNT_MISMATCH";
        meta.receivedAmount = event.amount;
        meta.receivedCurrency = event.currency;
      } else {
        delete meta.failureReason;
      }
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: effect.paymentStatus,
          ...(paid && taken
            ? { transactionId: paid.transactionId, paidAt: new Date() }
            : {}),
          metadata: meta as Prisma.InputJsonObject,
        },
      });
    }
    if (effect.scheduleConsultation) {
      await tx.consultation.update({
        where: { id: payment.consultationId },
        data: { status: ConsultationStatus.SCHEDULED, paymentDueAt: null },
      });
    }
    if (!taken) return { outcome: effect.outcome };

    const now = await rereadPayment(tx, payment.id);
    if (effect.outcome === "REFUND_PENDING") {
      const refund = await refundsService.openRemaining(
        tx,
        now,
        RefundCause.LATE_PAYMENT,
        "Paid after the booking had ended",
      );
      return { outcome: effect.outcome, sendRefundId: refund?.id };
    }
    // Paid only after the consultation (an admin override): it earns now.
    await ledgerService.accrue(tx, now);
    return {
      outcome: effect.outcome,
      invoiceDue: true,
      scheduled: effect.scheduleConsultation,
    };
  }

  /**
   * Sandbox only: builds the signed event the provider would send for this
   * payment. The caller posts it to the real webhook route.
   */
  async buildSandboxEvent(
    paymentId: string,
    user: RequestingUser,
    input: SandboxCompleteInput,
  ): Promise<{ raw: string; signature: string }> {
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        consultation: { select: { patientId: true } },
        refunds: {
          where: { status: RefundStatus.PENDING },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 1,
        },
      },
    });
    if (!payment) throw new NotFoundError("Payment", paymentId);
    if (
      user.role !== UserRole.ADMIN &&
      payment.consultation.patientId !== user.userId
    ) {
      throw new ForbiddenError("You can only complete your own payments");
    }
    const id = crypto.randomUUID().replace(/-/g, "");
    const base = {
      consultationId: payment.consultationId,
      paymentId: payment.id,
      currency: payment.currency,
      amount: Number(payment.amount.toFixed(2)),
    };
    let body: { event: string; data: Record<string, unknown> };
    if (input.outcome === "success") {
      body = {
        event: "payment.succeeded",
        data: { ...base, transactionId: `sandbox_txn_${id}` },
      };
    } else if (input.outcome === "failure") {
      body = {
        event: "payment.failed",
        data: {
          ...base,
          failureReason: input.failureReason ?? "Declined in sandbox",
        },
      };
    } else {
      const refund = payment.refunds[0];
      body = {
        event:
          input.outcome === "refund" ? "refund.processed" : "refund.failed",
        data: {
          ...base,
          transactionId: refund?.providerRefundId ?? `sandbox_rfnd_${id}`,
          ...(refund
            ? { refundId: refund.id, amount: Number(refund.amount.toFixed(2)) }
            : {}),
          ...(input.outcome === "refund_failure"
            ? { failureReason: input.failureReason ?? "Refused in sandbox" }
            : {}),
        },
      };
    }
    const raw = JSON.stringify({ eventId: `evt_sandbox_${id}`, ...body });
    return {
      raw,
      signature: signWebhookPayload(raw, env.PAYMENT_WEBHOOK_SECRET),
    };
  }

  /** INSERT … ON CONFLICT DO NOTHING; false means the eventId was seen before. */
  private async insertEvent(
    db: Tx | typeof prisma,
    event: { eventId: string; name: string },
    paymentId: string | null,
    outcome: string,
  ): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      INSERT INTO payment_webhook_events (id, "eventId", "eventType", "paymentId", outcome, "receivedAt")
      VALUES (${crypto.randomUUID()}::uuid, ${event.eventId}, ${event.name.slice(0, 64)},
              ${paymentId}::uuid, ${outcome}, now())
      ON CONFLICT ("eventId") DO NOTHING
      RETURNING id`;
    return rows.length > 0;
  }

  /** Records an event that changes no payment; returns IDEMPOTENT_IGNORE for a repeat. */
  private async recordStandalone(
    event: { eventId: string; name: string },
    outcome: WebhookOutcome,
  ): Promise<WebhookOutcome> {
    const fresh = await this.insertEvent(prisma, event, null, outcome);
    return fresh ? outcome : "IDEMPOTENT_IGNORE";
  }

  private async audit(
    status: WebhookOutcome,
    paymentId: string | null,
    event: { eventId: string; name: string },
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const entry = WEBHOOK_AUDIT[status];
    if (!entry) return;
    await auditService.record({
      actorRole: "PAYMENT_GATEWAY",
      action: entry.action,
      resourceType: "Payment",
      resourceId: paymentId ?? undefined,
      outcome: entry.outcome,
      metadata: {
        ...metadata,
        eventId: event.eventId,
        event: event.name,
        result: status,
      },
    });
  }
}

/** The sandbox exists only with the mock provider, outside production (QA-08). */
export function sandboxEnabled(): boolean {
  return env.PAYMENT_PROVIDER === "mock" && env.NODE_ENV !== "production";
}

export const paymentsService = new PaymentsService();
