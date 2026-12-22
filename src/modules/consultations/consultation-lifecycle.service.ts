import {
  AuditOutcome,
  ConsultationStatus,
  PaymentStatus,
  Prisma,
  RefundCause,
  SlotStatus,
  UserRole,
  type AvailabilitySlot,
  type Consultation,
} from "@prisma/client";
import { invalidateSearchCache } from "../search/search-cache.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { prisma } from "../../config/database.js";
import { notificationsService } from "../notifications/notifications.service.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { auditService } from "../../shared/security/audit.service.js";
import {
  isTransientDatabaseError,
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  ConcurrencyConflictError,
  ForbiddenError,
  InvalidStateTransitionError,
  NotFoundError,
} from "../../shared/errors/app-error.js";
import { announceConsultationEnded } from "./consultation-events.js";
import { canCancel, type Actor } from "./state-machine.js";
import { lockPayment, restatePayment } from "../payments/locked-payment.js";
import { queueRefund, refundsService } from "../payments/refunds.service.js";

type Tx = Prisma.TransactionClient;

export interface CancelActor {
  /** null for the system (payment-hold expiry). */
  userId: string | null;
  role: Actor;
}

export interface CancelOutcome {
  consultation: Consultation;
  previousStatus: ConsultationStatus;
  slotFreed: boolean;
  refundPending: boolean;
  /** Send this refund to the provider after the commit (Phase 12). */
  refundId?: string;
}

export type { RequestMeta };

/** When an unpaid booking stops holding its slot. */
export function paymentDeadline(c: {
  paymentDueAt: Date | null;
  createdAt: Date;
}): Date {
  return (
    c.paymentDueAt ??
    new Date(c.createdAt.getTime() + env.PAYMENT_HOLD_MINUTES * 60_000)
  );
}

export function isPaymentHoldExpired(
  c: { status: ConsultationStatus; paymentDueAt: Date | null; createdAt: Date },
  now: Date,
): boolean {
  return (
    c.status === ConsultationStatus.PENDING_PAYMENT &&
    paymentDeadline(c).getTime() <= now.getTime()
  );
}

/**
 * The booking moved to another slot between reading its slot id and locking
 * that slot (Phase 10). The transaction starts over with the new slot.
 */
export class BookingMovedError extends Error {
  constructor() {
    super("The booking moved to another slot; retry with that slot locked");
    this.name = "BookingMovedError";
  }
}

export const EXPIRY_REASON = "Payment was not completed in time";

/**
 * The single place a consultation is cancelled (QA-07, QA-19, QA-49).
 *
 * Lock order everywhere is slot -> consultation -> payment, so cancellation,
 * booking, slot cancellation and the expiry job never deadlock each other.
 */
export class ConsultationLifecycleService {
  /** Locks the slot row. Returns false when the row is gone. */
  async lockSlot(tx: Tx, slotId: string, skipLocked = false): Promise<boolean> {
    const rows = skipLocked
      ? await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM availability_slots WHERE id = ${slotId}::uuid
          FOR UPDATE SKIP LOCKED`
      : await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM availability_slots WHERE id = ${slotId}::uuid
          FOR UPDATE`;
    return rows.length > 0;
  }

  async lockConsultation(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT id FROM consultations WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.consultation.findUnique({
      where: { id },
      include: { slot: true, payment: true },
    });
  }

  /**
   * Gives back the slot of a booking that ended or moved, if it is still in
   * the future: open for others, or closed when the doctor's schedule template
   * no longer has it (Phase 10). The slot must be locked.
   */
  async releaseSlot(
    tx: Tx,
    slot: Pick<
      AvailabilitySlot,
      "id" | "status" | "startTime" | "closeOnRelease"
    >,
    now: Date,
  ): Promise<boolean> {
    const held =
      slot.status === SlotStatus.BOOKED || slot.status === SlotStatus.HELD;
    if (!held || slot.startTime.getTime() <= now.getTime()) return false;
    await tx.availabilitySlot.update({
      where: { id: slot.id },
      data: {
        status: slot.closeOnRelease
          ? SlotStatus.CANCELLED
          : SlotStatus.AVAILABLE,
        heldUntil: null,
        closeOnRelease: false,
      },
    });
    return !slot.closeOnRelease;
  }

  /**
   * Cancels a consultation whose slot (`lockedSlotId`) the caller has already
   * locked in `tx`. Throws BookingMovedError if it is on another slot now.
   * Frees a future slot, opens a refund of a captured payment (which then
   * is REFUND_PENDING) and releases the active-slot claim.
   */
  async cancelLocked(
    tx: Tx,
    params: {
      consultationId: string;
      lockedSlotId: string;
      actor: CancelActor;
      reason: string;
      now?: Date;
    },
  ): Promise<CancelOutcome> {
    const now = params.now ?? new Date();
    const c = await this.lockConsultation(tx, params.consultationId);
    if (!c) throw new NotFoundError("Consultation", params.consultationId);

    if (c.slotId !== params.lockedSlotId) throw new BookingMovedError();

    const check = canCancel(c.status, params.actor.role);
    if (!check.ok) throw new InvalidStateTransitionError(check.reason);

    const consultation = await tx.consultation.update({
      where: { id: c.id },
      data: {
        status: ConsultationStatus.CANCELLED,
        cancelledBy: params.actor.userId,
        cancellationReason: params.reason,
        activeSlotId: null,
        paymentDueAt: null,
      },
    });

    const slotFreed = await this.releaseSlot(tx, c.slot, now);

    let refundPending = false;
    let refundId: string | undefined;
    const payment = c.payment && (await lockPayment(tx, c.payment.id));
    if (payment?.status === PaymentStatus.SUCCESS) {
      const refund = await refundsService.openRemaining(
        tx,
        payment,
        RefundCause.CANCELLATION,
        "Booking cancelled",
      );
      refundId = refund?.id;
      await restatePayment(tx, payment.id);
      refundPending = true;
    }

    return {
      consultation,
      previousStatus: c.status,
      slotFreed,
      refundPending,
      refundId,
    };
  }

  /**
   * Cancels an unpaid booking whose payment hold has expired, if it still is
   * one once locked (it may have been paid a moment ago). The slot must be
   * locked by the caller. Returns null when there is nothing to expire.
   */
  async expireLocked(
    tx: Tx,
    consultationId: string,
    now: Date,
  ): Promise<CancelOutcome | null> {
    const c = await this.lockConsultation(tx, consultationId);
    if (!c || !isPaymentHoldExpired(c, now)) return null;
    return this.cancelLocked(tx, {
      consultationId,
      lockedSlotId: c.slotId, // unpaid bookings never move (canReschedule)
      actor: { userId: null, role: "SYSTEM" },
      reason: EXPIRY_REASON,
      now,
    });
  }

  /**
   * Cancels on behalf of a user: checks they are a party to the booking (or an
   * admin), then cancels under the slot lock and writes the audit entry.
   */
  async cancel(
    consultationId: string,
    actor: { userId: string; role: UserRole },
    reason: string,
    meta: RequestMeta = {},
  ): Promise<Consultation> {
    const existing = await prisma.consultation.findUnique({
      where: { id: consultationId },
      select: {
        patientId: true,
        doctor: { select: { userId: true } },
      },
    });
    if (!existing) throw new NotFoundError("Consultation", consultationId);

    const isPatient = existing.patientId === actor.userId;
    const isDoctor = existing.doctor.userId === actor.userId;
    const isAdmin = actor.role === UserRole.ADMIN;
    if (!isPatient && !isDoctor && !isAdmin) {
      throw new ForbiddenError(
        "You do not have permission to cancel this consultation",
      );
    }
    // A user who is both patient and doctor of the booking cannot exist in
    // practice; act with the role the token carries.
    const role: Actor = actor.role;

    const outcome = await withTransactionRetry(
      () =>
        prisma.$transaction(async (tx) => {
          // Read per attempt: rescheduling may have moved the booking.
          const { slotId } = await tx.consultation.findUniqueOrThrow({
            where: { id: consultationId },
            select: { slotId: true },
          });
          await this.lockSlot(tx, slotId);
          return this.cancelLocked(tx, {
            consultationId,
            lockedSlotId: slotId,
            actor: { userId: actor.userId, role },
            reason,
          });
        }, TX_LIMITS),
      {
        retryIf: (err) => err instanceof BookingMovedError,
        onExhausted: (err) =>
          isTransientDatabaseError(err)
            ? err
            : new ConcurrencyConflictError(
                "The booking changed while it was being cancelled. Please retry.",
              ),
      },
    );

    await this.auditCancellation(outcome, actor, reason, meta);
    if (outcome.refundId) await queueRefund(outcome.refundId);
    if (outcome.slotFreed) await invalidateSearchCache("slot freed");
    await announceConsultationEnded(outcome.consultation);
    return outcome.consultation;
  }

  async auditCancellation(
    outcome: CancelOutcome,
    actor: { userId: string | null; role: Actor },
    reason: string,
    meta: RequestMeta = {},
  ): Promise<void> {
    const system = actor.userId === null;
    await auditService.record({
      actorId: actor.userId ?? undefined,
      actorRole: system ? "SYSTEM" : actor.role,
      action: system
        ? "CONSULTATION_PAYMENT_HOLD_EXPIRED"
        : "CONSULTATION_BOOKING_CANCELLED",
      resourceType: "Consultation",
      resourceId: outcome.consultation.id,
      outcome: AuditOutcome.SUCCESS,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      correlationId: meta.correlationId,
      metadata: {
        reason,
        previousStatus: outcome.previousStatus,
        slotFreed: outcome.slotFreed,
        refundPending: outcome.refundPending,
      },
    });
    if (system) {
      logger.info(
        { consultationId: outcome.consultation.id },
        "Unpaid booking expired and its slot was released",
      );
    }
    // Every cancellation path ends here, so the parties hear of each one
    // (Phase 13). A doctor never heard of a booking that was never paid.
    await notificationsService.queue({
      kind: "booking.cancelled",
      consultationId: outcome.consultation.id,
      notifyDoctor:
        outcome.previousStatus !== ConsultationStatus.PENDING_PAYMENT,
    });
    await notificationsService.cancelReminders(
      outcome.consultation.id,
      outcome.consultation.scheduledStartTime,
    );
  }
}

export const consultationLifecycle = new ConsultationLifecycleService();
