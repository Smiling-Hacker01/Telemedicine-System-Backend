import {
  ConsultationStatus,
  UserRole,
  AuditOutcome,
  Prisma,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { notificationsService } from "../notifications/notifications.service.js";
import { auditService } from "../../shared/security/audit.service.js";
import {
  ConcurrencyConflictError,
  ConsultationNotOpenError,
  ConsultationNotesLockedError,
  NotFoundError,
  ForbiddenError,
  InvalidStateTransitionError,
} from "../../shared/errors/app-error.js";
import {
  UpdateConsultationNotesInput,
  UpdateConsultationStatusInput,
} from "./consultations.schemas.js";
import {
  announceConsultationEnded,
  publishConsultationEvent,
} from "./consultation-events.js";
import {
  canEditClinicalNotes,
  canTransition,
  TERMINAL_STATUSES,
} from "./state-machine.js";
import {
  consultationLifecycle,
  ConsultationLifecycleService,
  type RequestMeta,
} from "./consultation-lifecycle.service.js";
import {
  consultationViewInclude,
  type ConsultationView,
} from "./consultations.dto.js";
import { auditConsultationView } from "./consultation-audit.js";
import { canCommunicate } from "./open-window.js";
import { sealNote } from "./notes-crypto.js";
import { TX_LIMITS } from "../../shared/db/transaction-retry.js";
import { EARNING_STATUSES, ledgerService } from "../payments/ledger.service.js";
import { lockPayment } from "../payments/locked-payment.js";

type RequestingUser = { userId: string; role: UserRole };

export class ConsultationsService {
  constructor(
    private lifecycle: ConsultationLifecycleService = consultationLifecycle,
  ) {}

  private view(consultationId: string): Promise<ConsultationView> {
    return prisma.consultation.findUniqueOrThrow({
      where: { id: consultationId },
      include: consultationViewInclude,
    });
  }

  async updateStatus(
    consultationId: string,
    requestingUser: RequestingUser,
    input: UpdateConsultationStatusInput,
    meta: RequestMeta = {},
  ): Promise<ConsultationView> {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: {
        doctor: { select: { userId: true } },
        payment: { select: { id: true } },
      },
    });
    if (!consultation) {
      throw new NotFoundError("Consultation", consultationId);
    }

    const isAssignedDoctor =
      consultation.doctor.userId === requestingUser.userId;
    const isAdmin = requestingUser.role === UserRole.ADMIN;
    if (!isAssignedDoctor && !isAdmin) {
      throw new ForbiddenError(
        "Only the assigned doctor or administrator can modify the consultation state",
      );
    }

    // QA-07: cancelling here does exactly what the cancel endpoint does.
    if (input.status === ConsultationStatus.CANCELLED) {
      await this.lifecycle.cancel(
        consultationId,
        requestingUser,
        input.cancellationReason!,
        meta,
      );
      return this.view(consultationId);
    }

    const from = consultation.status;
    const to = input.status;
    const check = canTransition(from, to, requestingUser.role, {
      overrideReason: input.overrideReason,
    });
    if (!check.ok) throw new InvalidStateTransitionError(check.reason);

    const now = new Date();
    // Starting opens the room, so it follows the same window as joining it:
    // from 10 minutes before the booked start until the booked end.
    if (
      from === ConsultationStatus.SCHEDULED &&
      to === ConsultationStatus.IN_PROGRESS
    ) {
      const open = canCommunicate(consultation, now);
      if (!open.ok)
        throw new ConsultationNotOpenError(open.reason, open.message);
    }
    const data: Prisma.ConsultationUpdateManyMutationInput = { status: to };
    if (
      to === ConsultationStatus.IN_PROGRESS &&
      !consultation.actualStartTime
    ) {
      data.actualStartTime = now;
    }
    if (to === ConsultationStatus.COMPLETED) data.actualEndTime = now;
    if (to === ConsultationStatus.SCHEDULED) data.paymentDueAt = null;

    // Compare-and-set on the status read above: a concurrent change (a
    // payment, a cancellation, another doctor click) makes this a 409 rather
    // than a lost update.
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.consultation.updateMany({
        where: { id: consultationId, status: from },
        data,
      });
      if (count === 0) {
        throw new ConcurrencyConflictError(
          "The consultation changed while it was being updated. Reload and retry.",
        );
      }
      // It took place (or the patient stayed away): the doctor has earned it.
      if (consultation.payment && EARNING_STATUSES.includes(to)) {
        const payment = await lockPayment(tx, consultation.payment.id);
        await ledgerService.accrue(tx, payment!);
      }
    }, TX_LIMITS);

    const overridden =
      from === ConsultationStatus.PENDING_PAYMENT &&
      to === ConsultationStatus.SCHEDULED;
    await auditService.record({
      actorId: requestingUser.userId,
      actorRole: requestingUser.role,
      action: overridden
        ? "CONSULTATION_PAYMENT_OVERRIDDEN"
        : `CONSULTATION_STATUS_${to}`,
      resourceType: "Consultation",
      resourceId: consultationId,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: {
        previousStatus: from,
        newStatus: to,
        ...(overridden ? { overrideReason: input.overrideReason } : {}),
      },
    });
    if (overridden) {
      await notificationsService.queue({
        kind: "booking.confirmed",
        consultationId,
      });
      await notificationsService.scheduleReminders(consultation);
    }
    if (TERMINAL_STATUSES.has(to)) {
      await announceConsultationEnded({ ...consultation, status: to });
    } else {
      await publishConsultationEvent(consultationId, {
        type: "status",
        status: to,
      });
    }

    return this.view(consultationId);
  }

  /**
   * Writes the assigned doctor's clinical notes (QA-39, decision D7). The
   * notes are encrypted at rest; the write is a compare-and-set on the status
   * that allowed it, so a consultation that moves on concurrently is not
   * written to.
   */
  async updateClinicalNotes(
    consultationId: string,
    requestingUser: RequestingUser,
    input: UpdateConsultationNotesInput,
    meta: RequestMeta = {},
  ): Promise<ConsultationView> {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: { doctor: { select: { userId: true } } },
    });
    if (!consultation) {
      throw new NotFoundError("Consultation", consultationId);
    }

    const audit = (outcome: AuditOutcome, metadata: Record<string, unknown>) =>
      auditService.record({
        actorId: requestingUser.userId,
        actorRole: requestingUser.role,
        action: "CONSULTATION_NOTES_UPDATED",
        resourceType: "Consultation",
        resourceId: consultationId,
        outcome,
        ...meta,
        metadata,
      });

    if (
      requestingUser.role !== UserRole.DOCTOR ||
      consultation.doctor.userId !== requestingUser.userId
    ) {
      await audit(AuditOutcome.FAILURE, { reason: "NOT_ASSIGNED_DOCTOR" });
      throw new ForbiddenError(
        "Only the doctor assigned to this consultation can write its clinical notes",
      );
    }

    const now = new Date();
    const check = canEditClinicalNotes(
      consultation.status,
      consultation.actualEndTime,
      now,
    );
    if (!check.ok) throw new ConsultationNotesLockedError(check.reason);

    const { count } = await prisma.consultation.updateMany({
      where: { id: consultationId, status: consultation.status },
      data: {
        clinicalNotes: sealNote(input.clinicalNotes),
        clinicalNotesUpdatedAt: now,
      },
    });
    if (count === 0) {
      throw new ConcurrencyConflictError(
        "The consultation changed while the notes were being saved. Reload and retry.",
      );
    }

    // The content stays out of the audit trail; its size does not.
    await audit(AuditOutcome.SUCCESS, {
      status: consultation.status,
      length: input.clinicalNotes.length,
      replaced: consultation.clinicalNotes !== null,
    });

    return this.view(consultationId);
  }

  async getConsultation(
    consultationId: string,
    requestingUser: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<ConsultationView> {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: consultationViewInclude,
    });

    if (!consultation) {
      throw new NotFoundError("Consultation", consultationId);
    }

    const allowed =
      consultation.patientId === requestingUser.userId ||
      consultation.doctor.userId === requestingUser.userId ||
      requestingUser.role === UserRole.ADMIN;

    // QA-36: every read is audited, a refused one too.
    await auditConsultationView(
      consultationId,
      requestingUser,
      allowed,
      meta,
      "consultations",
    );
    if (!allowed) {
      throw new ForbiddenError(
        "You do not have permission to view this consultation",
      );
    }

    return consultation;
  }
}

export const consultationsService = new ConsultationsService();
