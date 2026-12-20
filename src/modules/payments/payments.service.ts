import crypto from "crypto";
import {
  AuditOutcome,
  ConsultationStatus,
  PaymentStatus,
  Prisma,
  UserRole,
  type Payment,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { auditService } from "../../shared/security/audit.service.js";
import { paymentTransactionsCounter } from "../../infrastructure/observability/metrics.js";
import {
  AppError,
  ConcurrencyConflictError,
  ForbiddenError,
  InvalidStateTransitionError,
  MalformedBodyError,
  NotFoundError,
  PaymentHoldExpiredError,
  UnauthorizedError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import {
  isTransientDatabaseError,
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  consultationLifecycle,
  isPaymentHoldExpired,
  paymentDeadline,
  type RequestMeta,
} from "../consultations/consultation-lifecycle.service.js";
import {
  decideWebhookEffect,
  isKnownEvent,
  type KnownEvent,
  type WebhookOutcome,
} from "./payment-state.js";
import {
  webhookDataSchemas,
  webhookEnvelopeSchema,
  type SandboxCompleteInput,
} from "./payments.schemas.js";
import {
  signWebhookPayload,
  verifyWebhookSignature,
} from "./webhook-signature.js";

type Tx = Prisma.TransactionClient;
type RequestingUser = { userId: string; role: UserRole };

export interface WebhookResult {
  status: WebhookOutcome;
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

function publicPayment(p: Payment) {
  const meta = metadataObject(p.metadata);
  return {
    paymentId: p.id,
    consultationId: p.consultationId,
    status: p.status,
    amount: p.amount.toFixed(2),
    currency: p.currency,
    provider: p.provider,
    transactionId: p.transactionId,
    failureReason:
      typeof meta.failureReason === "string" ? meta.failureReason : null,
    updatedAt: p.updatedAt,
  };
}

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
      bookingReference: c.bookingReference,
      payBy: paymentDeadline(c),
      ...(sandboxEnabled()
        ? {
            sandboxCompleteUrl: `/api/v1/payments/sandbox/${payment.id}/complete`,
          }
        : {}),
    };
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
    signatureHeader: string | string[] | undefined,
    contentType: string | undefined,
  ): Promise<WebhookResult> {
    const body = raw ?? Buffer.alloc(0);
    const check = verifyWebhookSignature({
      raw: body,
      header: signatureHeader,
      secret: env.PAYMENT_WEBHOOK_SECRET,
      toleranceSec: env.PAYMENT_WEBHOOK_TOLERANCE_SEC,
    });
    if (!check.ok) {
      logger.warn(
        { reason: check.reason },
        "Rejected payment webhook signature",
      );
      throw new UnauthorizedError(
        check.reason === "missing"
          ? "Missing x-amrutam-signature header"
          : "Invalid webhook signature",
      );
    }

    if (!/^application\/json\b/i.test(contentType ?? "")) {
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
    const envelope = webhookEnvelopeSchema.parse(json);

    if (!isKnownEvent(envelope.event)) {
      const status = await this.recordStandalone(
        envelope,
        null,
        "EVENT_UNHANDLED",
      );
      logger.info(
        { event: envelope.event, eventId: envelope.eventId, status },
        "Unhandled payment event",
      );
      return { status };
    }
    const event: KnownEvent = envelope.event;
    const data = webhookDataSchemas[event].parse(envelope.data);

    const target = data.paymentId
      ? await prisma.payment.findUnique({
          where: { id: data.paymentId },
          include: { consultation: { select: { id: true, slotId: true } } },
        })
      : await prisma.payment.findUnique({
          where: { consultationId: data.consultationId },
          include: { consultation: { select: { id: true, slotId: true } } },
        });
    if (target && target.consultationId !== data.consultationId) {
      throw new ValidationError("paymentId and consultationId do not match");
    }
    if (!target) {
      const status = await this.recordStandalone(
        envelope,
        null,
        "PAYMENT_NOT_FOUND",
      );
      if (status === "PAYMENT_NOT_FOUND") {
        await this.audit(status, null, envelope, {
          consultationId: data.consultationId,
        });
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
          await tx.$queryRaw`SELECT id FROM consultations WHERE id = ${target.consultationId}::uuid FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM payments WHERE id = ${target.id}::uuid FOR UPDATE`;
          if (
            !(await this.insertEvent(
              tx,
              envelope.eventId,
              event,
              target.id,
              "PROCESSING",
            ))
          ) {
            return {
              status: "IDEMPOTENT_IGNORE" as WebhookOutcome,
              before: null,
            };
          }
          const payment = await tx.payment.findUniqueOrThrow({
            where: { id: target.id },
            include: { consultation: { select: { status: true } } },
          });

          const amountMatches =
            data.amount === undefined
              ? true
              : new Prisma.Decimal(String(data.amount)).equals(
                  payment.amount,
                ) && (data.currency ?? payment.currency) === payment.currency;
          let effect = decideWebhookEffect({
            event,
            payment: payment.status,
            consultation: payment.consultation.status,
            amountMatches,
          });

          const txnId =
            event === "payment.succeeded" ? data.transactionId : undefined;
          if (
            txnId &&
            effect.paymentStatus &&
            effect.outcome !== "AMOUNT_MISMATCH" &&
            (await tx.payment.findFirst({
              where: { transactionId: txnId, NOT: { id: payment.id } },
              select: { id: true },
            }))
          ) {
            effect = { outcome: "DUPLICATE_TRANSACTION" };
          }

          if (effect.paymentStatus) {
            const meta = metadataObject(payment.metadata);
            meta.lastEventId = envelope.eventId;
            meta.lastEvent = event;
            if (event === "payment.failed") {
              meta.failureReason =
                "failureReason" in data && data.failureReason
                  ? data.failureReason
                  : "Declined";
            }
            if (effect.outcome === "AMOUNT_MISMATCH") {
              meta.failureReason = "AMOUNT_MISMATCH";
              meta.receivedAmount = String(data.amount);
              meta.receivedCurrency = data.currency;
            }
            if (event === "refund.processed") {
              meta.refundTransactionId = data.transactionId;
              meta.refundedAt = new Date().toISOString();
            }
            if (
              effect.outcome === "PAYMENT_SUCCESS" ||
              effect.outcome === "REFUND_PENDING"
            ) {
              delete meta.failureReason;
            }
            await tx.payment.update({
              where: { id: payment.id },
              data: {
                status: effect.paymentStatus,
                ...(txnId && effect.outcome !== "AMOUNT_MISMATCH"
                  ? { transactionId: txnId }
                  : {}),
                metadata: meta as Prisma.InputJsonObject,
              },
            });
          }
          if (effect.scheduleConsultation) {
            await tx.consultation.update({
              where: { id: payment.consultationId },
              data: {
                status: ConsultationStatus.SCHEDULED,
                paymentDueAt: null,
              },
            });
          }
          await tx.paymentWebhookEvent.update({
            where: { eventId: envelope.eventId },
            data: { outcome: effect.outcome },
          });
          return {
            status: effect.outcome,
            before: {
              paymentStatus: payment.status,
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

    if (result.before) {
      paymentTransactionsCounter.inc({
        status: result.status,
        provider: target.provider,
      });
      await this.audit(result.status, target.id, envelope, {
        consultationId: target.consultationId,
        transactionId: data.transactionId,
        amount: data.amount,
        currency: data.currency,
        previousPaymentStatus: result.before.paymentStatus,
        consultationStatus: result.before.consultationStatus,
      });
    } else {
      logger.info(
        { eventId: envelope.eventId },
        "Duplicate payment webhook ignored",
      );
    }
    return { status: result.status };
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
      include: { consultation: { select: { patientId: true } } },
    });
    if (!payment) throw new NotFoundError("Payment", paymentId);
    if (
      user.role !== UserRole.ADMIN &&
      payment.consultation.patientId !== user.userId
    ) {
      throw new ForbiddenError("You can only complete your own payments");
    }
    const id = crypto.randomUUID().replace(/-/g, "");
    const amount = Number(payment.amount.toFixed(2));
    const base = {
      consultationId: payment.consultationId,
      paymentId: payment.id,
      currency: payment.currency,
      amount,
    };
    const body =
      input.outcome === "success"
        ? {
            event: "payment.succeeded",
            data: { ...base, transactionId: `sandbox_txn_${id}` },
          }
        : input.outcome === "failure"
          ? {
              event: "payment.failed",
              data: {
                ...base,
                failureReason: input.failureReason ?? "Declined in sandbox",
              },
            }
          : {
              event: "refund.processed",
              data: { ...base, transactionId: `sandbox_rfnd_${id}` },
            };
    const raw = JSON.stringify({ eventId: `evt_sandbox_${id}`, ...body });
    return {
      raw,
      signature: signWebhookPayload(raw, env.PAYMENT_WEBHOOK_SECRET),
    };
  }

  /** INSERT … ON CONFLICT DO NOTHING; false means the eventId was seen before. */
  private async insertEvent(
    db: Tx | typeof prisma,
    eventId: string,
    eventType: string,
    paymentId: string | null,
    outcome: string,
  ): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      INSERT INTO payment_webhook_events (id, "eventId", "eventType", "paymentId", outcome, "receivedAt")
      VALUES (${crypto.randomUUID()}::uuid, ${eventId}, ${eventType.slice(0, 64)},
              ${paymentId}::uuid, ${outcome}, now())
      ON CONFLICT ("eventId") DO NOTHING
      RETURNING id`;
    return rows.length > 0;
  }

  /** Records an event that changes no payment; returns IDEMPOTENT_IGNORE for a repeat. */
  private async recordStandalone(
    envelope: { eventId: string; event: string },
    paymentId: string | null,
    outcome: WebhookOutcome,
  ): Promise<WebhookOutcome> {
    const fresh = await this.insertEvent(
      prisma,
      envelope.eventId,
      envelope.event,
      paymentId,
      outcome,
    );
    return fresh ? outcome : "IDEMPOTENT_IGNORE";
  }

  private async audit(
    status: WebhookOutcome,
    paymentId: string | null,
    envelope: { eventId: string; event: string },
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
        eventId: envelope.eventId,
        event: envelope.event,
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
