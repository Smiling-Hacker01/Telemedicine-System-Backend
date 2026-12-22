import { AuditOutcome, Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { redactSensitive } from "./redact.js";

export interface AuditEventParams {
  actorId?: string;
  actorRole?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  outcome?: AuditOutcome;
  ipAddress?: string;
  userAgent?: string;
  correlationId?: string;
  metadata?: Record<string, unknown>;
}

export class AuditService {
  /**
   * Records an immutable audit log entry in the database
   */
  async record(params: AuditEventParams): Promise<void> {
    try {
      // Secrets and PHI are redacted at any depth (QA-47).
      const sanitizedMeta = params.metadata
        ? redactSensitive(params.metadata)
        : undefined;

      await prisma.auditLog.create({
        data: {
          actorId: params.actorId || null,
          actorRole: params.actorRole || null,
          action: params.action,
          resourceType: params.resourceType,
          resourceId: params.resourceId || null,
          outcome: params.outcome || AuditOutcome.SUCCESS,
          ipAddress: params.ipAddress || null,
          userAgent: params.userAgent
            ? params.userAgent.substring(0, 500)
            : null,
          correlationId: params.correlationId || null,
          metadata:
            (sanitizedMeta as Prisma.InputJsonValue | undefined) ?? undefined,
        },
      });

      logger.info(
        {
          auditAction: params.action,
          actorId: params.actorId,
          resourceType: params.resourceType,
          resourceId: params.resourceId,
          outcome: params.outcome || AuditOutcome.SUCCESS,
          correlationId: params.correlationId,
        },
        "Audit event recorded",
      );
    } catch (err) {
      // Never let an audit logging failure crash the primary business flow, but log error with high priority
      logger.error(
        { error: err, auditParams: redactSensitive(params) },
        "Failed to persist audit log entry",
      );
    }
  }
}

export const auditService = new AuditService();
