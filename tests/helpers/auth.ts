import jwt from "jsonwebtoken";
import type { User } from "@prisma/client";
import { env } from "../../src/config/environment.js";
import type { JwtUserPayload } from "../../src/shared/types/auth.types.js";

/**
 * Issues an access token for a user without going through /auth/login.
 * This is the single place tests mint tokens, so when the token format
 * changes (token type claim, tokenVersion, etc.) only this helper changes.
 */
export function accessTokenFor(
  user: Pick<User, "id" | "email" | "role">,
  opts: { mfaVerified?: boolean; expiresIn?: string } = {},
): string {
  const payload: JwtUserPayload = {
    userId: user.id,
    email: user.email,
    role: user.role,
    mfaVerified: opts.mfaVerified ?? false,
  };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: (opts.expiresIn ?? "15m") as jwt.SignOptions["expiresIn"],
  });
}

export function authHeader(
  user: Pick<User, "id" | "email" | "role">,
  opts: { mfaVerified?: boolean } = {},
): { authorization: string } {
  return { authorization: `Bearer ${accessTokenFor(user, opts)}` };
}
