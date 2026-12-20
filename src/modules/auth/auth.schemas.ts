import { z } from "zod";
import { UserRole } from "@prisma/client";
import {
  email,
  existingPassword,
  newPassword,
  phone,
  text,
} from "../../shared/validation/schemas.js";

/** A 6-digit TOTP code. */
const totpCode = z
  .string()
  .regex(/^\d{6}$/, "TOTP token must be exactly 6 digits");

export const registerUserSchema = z.object({
  email,
  password: newPassword,
  // QA-02 (self-registration as ADMIN) is fixed in Phase 2.
  role: z.nativeEnum(UserRole).default(UserRole.PATIENT),
  firstName: text(1, 100),
  lastName: text(1, 100),
  phone: phone.optional(),
});

export const loginUserSchema = z.object({
  email,
  password: existingPassword,
});

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1, "Refresh token is required").max(4096),
});

export const verifyMfaSchema = z.object({
  token: totpCode,
});

export const mfaLoginSchema = z.object({
  mfaTicket: z.string().min(1, "MFA ticket is required").max(4096),
  totpToken: totpCode,
});

export const mfaRecoveryLoginSchema = z.object({
  mfaTicket: z.string().min(1, "MFA ticket is required").max(4096),
  recoveryCode: text(6, 32),
});

export type RegisterUserInput = z.infer<typeof registerUserSchema>;
export type LoginUserInput = z.infer<typeof loginUserSchema>;
export type RefreshTokenInput = z.infer<typeof refreshTokenSchema>;
export type VerifyMfaInput = z.infer<typeof verifyMfaSchema>;
export type MfaLoginInput = z.infer<typeof mfaLoginSchema>;
export type MfaRecoveryLoginInput = z.infer<typeof mfaRecoveryLoginSchema>;
