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
  // Public sign-up is for patients and doctors only (QA-02). Admins are
  // created on the server (`node dist/cli/create-admin.js`), or by the
  // seed script in development.
  role: z
    .enum([UserRole.PATIENT, UserRole.DOCTOR], {
      error: "role must be PATIENT or DOCTOR",
    })
    .default(UserRole.PATIENT),
  firstName: text(1, 100),
  lastName: text(1, 100),
  phone: phone.optional(),
});

export const loginUserSchema = z.object({
  email,
  password: existingPassword,
});

const refreshToken = z.string().min(1, "Refresh token is required").max(512);

export const refreshTokenSchema = z.object({ refreshToken });

export const logoutSchema = z.object({ refreshToken });

export const verifyMfaSchema = z.object({
  token: totpCode,
});

/** Re-enrolling while MFA is on needs a code from the current authenticator. */
export const setupMfaSchema = z.preprocess(
  // Fastify passes `null` when the request has no body.
  (value) => value ?? {},
  z.object({ totpToken: totpCode.optional() }),
);

export const disableMfaSchema = z.object({
  password: existingPassword,
  totpToken: totpCode,
});

export const mfaLoginSchema = z.object({
  mfaTicket: z.string().min(1, "MFA ticket is required").max(4096),
  totpToken: totpCode,
});

export const mfaRecoveryLoginSchema = z.object({
  mfaTicket: z.string().min(1, "MFA ticket is required").max(4096),
  recoveryCode: text(6, 32),
});

/** A token from an emailed link: 32 random bytes, base64url (43 chars). */
const actionToken = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, "token is not a valid link token");

export const verifyEmailSchema = z.object({ token: actionToken });

export const forgotPasswordSchema = z.object({ email });

export const resetPasswordSchema = z.object({
  token: actionToken,
  newPassword,
});

export const changePasswordSchema = z.object({
  currentPassword: existingPassword,
  newPassword,
});

export type RegisterUserInput = z.infer<typeof registerUserSchema>;
export type LoginUserInput = z.infer<typeof loginUserSchema>;
export type RefreshTokenInput = z.infer<typeof refreshTokenSchema>;
export type VerifyMfaInput = z.infer<typeof verifyMfaSchema>;
export type SetupMfaInput = z.infer<typeof setupMfaSchema>;
export type DisableMfaInput = z.infer<typeof disableMfaSchema>;
export type LogoutInput = z.infer<typeof logoutSchema>;
export type MfaLoginInput = z.infer<typeof mfaLoginSchema>;
export type MfaRecoveryLoginInput = z.infer<typeof mfaRecoveryLoginSchema>;
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
