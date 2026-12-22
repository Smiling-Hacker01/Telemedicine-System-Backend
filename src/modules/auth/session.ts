import crypto from "crypto";
import type { User } from "@prisma/client";
import { env } from "../../config/environment.js";
import type { AuthRepository } from "./auth.repository.js";
import {
  generateRefreshToken,
  refreshTokenExpiry,
  signAccessToken,
} from "../../shared/security/tokens.js";
import type { AuthTokens } from "../../shared/types/auth.types.js";

/** Who is calling, for audit records and refresh-token metadata. */
export interface RequestContext {
  ip?: string;
  userAgent?: string;
  correlationId?: string;
}

/**
 * Starts a new session: an access token plus a refresh token in a new
 * family. Rotation (AuthService.refreshToken) continues a family instead.
 * `user.tokenVersion` must be the current one, or the access token is
 * refused at once.
 */
export async function startSession(
  repo: Pick<AuthRepository, "createRefreshToken">,
  user: Pick<User, "id" | "email" | "role" | "tokenVersion">,
  mfaVerified: boolean,
  ctx: RequestContext,
): Promise<AuthTokens> {
  const { token, tokenHash } = generateRefreshToken();
  const expiresAt = refreshTokenExpiry();
  await repo.createRefreshToken({
    userId: user.id,
    familyId: crypto.randomUUID(),
    tokenHash,
    mfaVerified,
    expiresAt,
    ipAddress: ctx.ip,
    userAgent: ctx.userAgent?.slice(0, 500),
  });
  return {
    accessToken: signAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      mfaVerified,
      tokenVersion: user.tokenVersion,
    }),
    refreshToken: token,
    expiresIn: env.JWT_ACCESS_EXPIRY,
    refreshTokenExpiresAt: expiresAt.toISOString(),
  };
}
