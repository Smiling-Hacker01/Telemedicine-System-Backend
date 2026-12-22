/**
 * Who may use a consultation's call, chat, files and intake form: its patient
 * and its doctor, nobody else (administrators included; they have no part in
 * the conversation). A refusal is audited under the action that was tried.
 */
import {
  AuditOutcome,
  type ConsultationStatus,
  type ConsultationType,
  type UserRole,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import {
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";

export interface RequestingUser {
  userId: string;
  role: UserRole;
}

export interface PartyConsultation {
  id: string;
  status: ConsultationStatus;
  consultationType: ConsultationType;
  scheduledStartTime: Date;
  scheduledEndTime: Date;
  patientId: string;
  doctorUserId: string;
  party: "PATIENT" | "DOCTOR";
}

export async function requireParty(
  consultationId: string,
  user: RequestingUser,
  action: string,
  meta: RequestMeta = {},
): Promise<PartyConsultation> {
  const c = await prisma.consultation.findUnique({
    where: { id: consultationId },
    select: {
      id: true,
      status: true,
      consultationType: true,
      scheduledStartTime: true,
      scheduledEndTime: true,
      patientId: true,
      doctor: { select: { userId: true } },
    },
  });
  if (!c) throw new NotFoundError("Consultation", consultationId);

  const { doctor, ...consultation } = c;
  const party =
    c.patientId === user.userId
      ? "PATIENT"
      : doctor.userId === user.userId
        ? "DOCTOR"
        : null;
  if (!party) {
    await auditParty(action, consultationId, user, meta, {
      outcome: AuditOutcome.FAILURE,
      metadata: { reason: "NOT_A_PARTY" },
    });
    throw new ForbiddenError(
      "Only the patient and the doctor of this consultation can do this",
    );
  }
  return { ...consultation, doctorUserId: doctor.userId, party };
}

/** One audit row about a consultation, by one of its parties. */
export async function auditParty(
  action: string,
  consultationId: string,
  user: RequestingUser,
  meta: RequestMeta,
  opts: {
    outcome?: AuditOutcome;
    metadata?: Record<string, unknown>;
  } = {},
): Promise<void> {
  await auditService.record({
    actorId: user.userId,
    actorRole: user.role,
    action,
    resourceType: "Consultation",
    resourceId: consultationId,
    outcome: opts.outcome ?? AuditOutcome.SUCCESS,
    ...meta,
    metadata: opts.metadata,
  });
}
