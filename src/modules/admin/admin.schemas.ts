import { z } from "zod";
import { AuditOutcome, ConsultationStatus, UserRole } from "@prisma/client";
import {
  isoDateTime,
  pagination,
  text,
  uuid,
} from "../../shared/validation/schemas.js";

/** `from`/`to` (ISO date-times) with `from` not after `to`. */
const timeRange = {
  from: isoDateTime("from").optional(),
  to: isoDateTime("to").optional(),
};
function fromNotAfterTo(
  q: { from?: string; to?: string },
  ctx: z.RefinementCtx,
): void {
  if (q.from && q.to && new Date(q.from) > new Date(q.to)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["to"],
      message: "from must not be after to",
    });
  }
}

/** `true`/`false` in a query string (z.coerce.boolean would read "false" as true). */
const queryBoolean = z.enum(["true", "false"]).transform((v) => v === "true");

export const auditQuerySchema = z
  .object({
    ...pagination(100, 50),
    action: text(1, 100).optional(),
    resourceType: text(1, 100).optional(),
    actorId: uuid("actorId").optional(),
    outcome: z.nativeEnum(AuditOutcome).optional(),
    ...timeRange,
  })
  .superRefine(fromNotAfterTo);

/** The verification queue and doctor directory (QA-42). */
export const adminDoctorsQuerySchema = z.object({
  ...pagination(100, 20),
  verified: queryBoolean.optional(),
  /** Matches name, email or licence number (case-insensitive). */
  q: text(1, 100).optional(),
});

/** Every booking, for operations (QA-42). Dates filter the scheduled start. */
export const adminBookingsQuerySchema = z
  .object({
    ...pagination(100, 20),
    status: z.nativeEnum(ConsultationStatus).optional(),
    doctorId: uuid("doctorId").optional(),
    patientId: uuid("patientId").optional(),
    ...timeRange,
  })
  .superRefine(fromNotAfterTo);

/** Users for account management (Phase 9). */
export const adminUsersQuerySchema = z.object({
  ...pagination(100, 20),
  /** Matches email, first or last name (case-insensitive). */
  q: text(1, 100).optional(),
  role: z.nativeEnum(UserRole).optional(),
  active: queryBoolean.optional(),
  locked: queryBoolean.optional(),
  emailVerified: queryBoolean.optional(),
});

/** Every account action records why it was taken. */
export const adminUserActionSchema = z
  .object({ reason: text(10, 500) })
  .strict();

/** Resetting someone's MFA needs a fresh code from the admin's own app. */
export const adminResetMfaSchema = z
  .object({
    reason: text(10, 500),
    totpToken: z
      .string()
      .regex(/^\d{6}$/, "TOTP token must be exactly 6 digits"),
  })
  .strict();

export type AuditQueryInput = z.infer<typeof auditQuerySchema>;
export type AdminDoctorsQueryInput = z.infer<typeof adminDoctorsQuerySchema>;
export type AdminBookingsQueryInput = z.infer<typeof adminBookingsQuerySchema>;
export type AdminUsersQueryInput = z.infer<typeof adminUsersQuerySchema>;
export type AdminUserActionInput = z.infer<typeof adminUserActionSchema>;
export type AdminResetMfaInput = z.infer<typeof adminResetMfaSchema>;
