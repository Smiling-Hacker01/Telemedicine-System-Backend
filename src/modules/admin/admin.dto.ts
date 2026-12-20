import { z } from "zod";
import { AuditOutcome } from "@prisma/client";
import { dateTime, decimalString } from "../../shared/http/response-schemas.js";
import { consultationSummarySchema } from "../consultations/consultations.dto.js";

export const dashboardSchema = z.object({
  overview: z.object({
    totalPatients: z.number().int(),
    totalDoctors: z.number().int(),
    verifiedDoctors: z.number().int(),
    totalConsultations: z.number().int(),
    completionRate: z.string(),
    totalRevenue: decimalString,
    totalSuccessfulTransactions: z.number().int(),
  }),
  consultationBreakdown: z.record(z.string(), z.number().int()),
  /** Summaries only: no notes (the dashboard is not a clinical view). */
  recentBookings: z.array(consultationSummarySchema),
});

/** A booking in the admin list: both parties, no notes (QA-42). */
export const adminBookingSchema = consultationSummarySchema;

/**
 * Audit rows for compliance review. Administrators may see the actor's
 * account email and network details; metadata is already redacted at write.
 */
export const auditLogSchema = z.object({
  id: z.string(),
  actorId: z.string().nullable(),
  actorRole: z.string().nullable(),
  action: z.string(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  outcome: z.nativeEnum(AuditOutcome),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  correlationId: z.string().nullable(),
  metadata: z.unknown(),
  timestamp: dateTime,
  user: z
    .object({
      email: z.string(),
      role: z.string(),
      profile: z
        .object({ firstName: z.string(), lastName: z.string() })
        .nullable(),
    })
    .nullable(),
});
