import * as OTPAuth from "otpauth";
import type { User } from "@prisma/client";
import { signAccessToken } from "../../src/shared/security/tokens.js";

type TokenUser = Pick<User, "id" | "email" | "role"> &
  Partial<Pick<User, "tokenVersion">>;

/**
 * Issues an access token for a user without going through /auth/login, using
 * the production signer so tokens match the real format exactly.
 */
export function accessTokenFor(
  user: TokenUser,
  opts: { mfaVerified?: boolean; expiresInSec?: number } = {},
): string {
  return signAccessToken(
    {
      userId: user.id,
      email: user.email,
      role: user.role,
      mfaVerified: opts.mfaVerified ?? false,
      tokenVersion: user.tokenVersion ?? 0,
    },
    opts.expiresInSec,
  );
}

/**
 * Authorization header for a user. Admins get an MFA-verified session by
 * default, because admin routes require one; pass `mfaVerified: false` to
 * test that requirement.
 */
export function authHeader(
  user: TokenUser,
  opts: { mfaVerified?: boolean } = {},
): { authorization: string } {
  const mfaVerified = opts.mfaVerified ?? user.role === "ADMIN";
  return { authorization: `Bearer ${accessTokenFor(user, { mfaVerified })}` };
}

/** The current TOTP code for a base32 secret (offset in 30 s steps). */
export function totpFor(secretBase32: string, offsetSteps = 0): string {
  const totp = new OTPAuth.TOTP({
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.generate({ timestamp: Date.now() + offsetSteps * 30_000 });
}
