/**
 * What a doctor sees of a patient's past (Phase 11, decision D11): only the
 * consultations this doctor had with them, never another doctor's.
 */
import { AuditOutcome } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import {
  DoctorProfileRequiredError,
  NotFoundError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";
import { consultationViewInclude } from "./consultations.dto.js";
import type { RequestingUser } from "./party-access.js";

export class PatientHistoryService {
  async getForDoctor(
    user: RequestingUser,
    patientId: string,
    { page, limit }: { page: number; limit: number },
    meta: RequestMeta = {},
  ) {
    const doctor = await prisma.doctor.findUnique({
      where: { userId: user.userId },
      select: { id: true },
    });
    if (!doctor) throw new DoctorProfileRequiredError();

    const where = { doctorId: doctor.id, patientId };
    const [items, total] = await prisma.$transaction(
      [
        prisma.consultation.findMany({
          where,
          include: consultationViewInclude,
          orderBy: [{ scheduledStartTime: "desc" }, { id: "desc" }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.consultation.count({ where }),
      ],
      SNAPSHOT_READ,
    );

    // The same answer for a stranger as for nobody at all.
    const known = total > 0;
    await auditService.record({
      actorId: user.userId,
      actorRole: user.role,
      action: "PATIENT_HISTORY_VIEWED",
      resourceType: "User",
      resourceId: patientId,
      outcome: known ? AuditOutcome.SUCCESS : AuditOutcome.FAILURE,
      ...meta,
      metadata: known
        ? { page, consultationIds: items.map((c) => c.id) }
        : { reason: "NOT_A_PATIENT_OF_THIS_DOCTOR" },
    });
    if (!known) throw new NotFoundError("Patient", patientId);

    return {
      items,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }
}

export const patientHistoryService = new PatientHistoryService();
