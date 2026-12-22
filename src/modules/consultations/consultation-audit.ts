import { AuditOutcome, type UserRole } from "@prisma/client";
import { auditService } from "../../shared/security/audit.service.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";

/**
 * QA-36: one CONSULTATION_VIEWED row per read of a consultation, SUCCESS when
 * it was served and FAILURE when it was refused (403). `via` names the
 * endpoint family, as the same record is reachable through two.
 */
export async function auditConsultationView(
  consultationId: string,
  viewer: { userId: string; role: UserRole },
  allowed: boolean,
  meta: RequestMeta,
  via: "bookings" | "consultations",
): Promise<void> {
  await auditService.record({
    actorId: viewer.userId,
    actorRole: viewer.role,
    action: "CONSULTATION_VIEWED",
    resourceType: "Consultation",
    resourceId: consultationId,
    outcome: allowed ? AuditOutcome.SUCCESS : AuditOutcome.FAILURE,
    ...meta,
    metadata: { via },
  });
}
