import {
  ConsultationStatus,
  UserRole,
  AuditOutcome,
  Prisma,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { auditService } from "../../shared/security/audit.service.js";
import {
  ConcurrencyConflictError,
  NotFoundError,
  ForbiddenError,
  InvalidStateTransitionError,
} from "../../shared/errors/app-error.js";
import { UpdateConsultationStatusInput } from "./consultations.schemas.js";
import { canTransition } from "./state-machine.js";
import {
  consultationLifecycle,
  ConsultationLifecycleService,
  type RequestMeta,
} from "./consultation-lifecycle.service.js";

type RequestingUser = { userId: string; role: UserRole };

export class ConsultationsService {
  constructor(
    private lifecycle: ConsultationLifecycleService = consultationLifecycle,
  ) {}

  async updateStatus(
    consultationId: string,
    requestingUser: RequestingUser,
    input: UpdateConsultationStatusInput,
    meta: RequestMeta = {},
  ) {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: { doctor: { select: { userId: true } } },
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
      return this.lifecycle.cancel(
        consultationId,
        requestingUser,
        input.cancellationReason!,
        meta,
      );
    }

    const from = consultation.status;
    const to = input.status;
    const check = canTransition(from, to, requestingUser.role, {
      overrideReason: input.overrideReason,
    });
    if (!check.ok) throw new InvalidStateTransitionError(check.reason);

    const now = new Date();
    const data: Prisma.ConsultationUpdateManyMutationInput = { status: to };
    if (input.notes !== undefined) data.notes = input.notes;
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
    const { count } = await prisma.consultation.updateMany({
      where: { id: consultationId, status: from },
      data,
    });
    if (count === 0) {
      throw new ConcurrencyConflictError(
        "The consultation changed while it was being updated. Reload and retry.",
      );
    }
    const updated = await prisma.consultation.findUniqueOrThrow({
      where: { id: consultationId },
    });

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
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      correlationId: meta.correlationId,
      metadata: {
        previousStatus: from,
        newStatus: to,
        ...(overridden ? { overrideReason: input.overrideReason } : {}),
      },
    });

    return updated;
  }

  async getConsultation(
    consultationId: string,
    requestingUser: RequestingUser,
  ) {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: {
        doctor: {
          include: { user: { select: { email: true, profile: true } } },
        },
        patient: { select: { id: true, email: true, profile: true } },
        slot: true,
        prescription: true,
        payment: true,
      },
    });

    if (!consultation) {
      throw new NotFoundError("Consultation", consultationId);
    }

    const isPatient = consultation.patientId === requestingUser.userId;
    const isDoctor = consultation.doctor.userId === requestingUser.userId;
    const isAdmin = requestingUser.role === UserRole.ADMIN;

    if (!isPatient && !isDoctor && !isAdmin) {
      throw new ForbiddenError(
        "You do not have permission to view this consultation",
      );
    }

    return consultation;
  }
}

export const consultationsService = new ConsultationsService();
