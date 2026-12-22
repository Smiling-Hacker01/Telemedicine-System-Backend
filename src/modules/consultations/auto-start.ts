/**
 * A consultation starts by itself once both parties are there (Phase 11):
 * both in the call, or both writing in a chat consultation. One alone is not
 * enough, so a no-show can still be recorded.
 */
import { ConsultationStatus, Prisma } from "@prisma/client";
import { auditService } from "../../shared/security/audit.service.js";
import { publishConsultationEvent } from "./consultation-events.js";

/** SCHEDULED -> IN_PROGRESS. The consultation row must be locked in `tx`. */
export async function startLocked(
  tx: Prisma.TransactionClient,
  consultationId: string,
  at: Date,
): Promise<boolean> {
  const { count } = await tx.consultation.updateMany({
    where: { id: consultationId, status: ConsultationStatus.SCHEDULED },
    data: { status: ConsultationStatus.IN_PROGRESS, actualStartTime: at },
  });
  return count === 1;
}

/** After the commit: the audit row, and the news for open connections. */
export async function announceStarted(
  consultationId: string,
  via: "call" | "chat",
): Promise<void> {
  await auditService.record({
    actorRole: "SYSTEM",
    action: "CONSULTATION_STATUS_IN_PROGRESS",
    resourceType: "Consultation",
    resourceId: consultationId,
    metadata: {
      previousStatus: ConsultationStatus.SCHEDULED,
      newStatus: ConsultationStatus.IN_PROGRESS,
      via,
    },
  });
  await publishConsultationEvent(consultationId, {
    type: "status",
    status: ConsultationStatus.IN_PROGRESS,
  });
}
