import { z } from "zod";
import { AuditOutcome, UserRole } from "@prisma/client";
import type { AdminUserRecord } from "./admin-users.service.js";
import { dateTime, decimalString } from "../../shared/http/response-schemas.js";
import { consultationSummarySchema } from "../consultations/consultations.dto.js";

export const dashboardSchema = z.object({
  overview: z.object({
    totalPatients: z.number().int(),
    totalDoctors: z.number().int(),
    verifiedDoctors: z.number().int(),
    totalConsultations: z.number().int(),
    /** Completed consultations as a percentage of all, "50.00" (no % sign, like feePercent). */
    completionRate: decimalString,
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

/** An account as administrators manage it. No password, MFA secret or PII beyond the name. */
export const adminUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z.nativeEnum(UserRole),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  isActive: z.boolean(),
  emailVerified: z.boolean(),
  mfaEnabled: z.boolean(),
  failedLoginAttempts: z.number().int(),
  locked: z.boolean(),
  lockedUntil: dateTime.nullable(),
  doctorId: z.string().nullable(),
  doctorVerified: z.boolean().nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

export type AdminUserDto = z.output<typeof adminUserSchema>;

export function toAdminUser(
  u: AdminUserRecord,
  now = new Date(),
): AdminUserDto {
  const locked = u.lockedUntil !== null && u.lockedUntil > now;
  return {
    id: u.id,
    email: u.email,
    role: u.role,
    firstName: u.profile?.firstName ?? null,
    lastName: u.profile?.lastName ?? null,
    isActive: u.isActive,
    emailVerified: u.isEmailVerified,
    mfaEnabled: u.mfaEnabled,
    failedLoginAttempts: u.failedLoginAttempts,
    locked,
    lockedUntil: locked ? u.lockedUntil : null,
    doctorId: u.doctor?.id ?? null,
    doctorVerified: u.doctor?.isVerified ?? null,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
}
