import { UserRole } from "@prisma/client";

/** The authenticated caller, set on `request.user` by authenticateToken. */
export interface JwtUserPayload {
  userId: string;
  email: string;
  /** Current role from the database (not the token). */
  role: UserRole;
  mfaVerified: boolean;
  /** Current email-verification state from the database (Phase 9). */
  emailVerified: boolean;
  /** Bumped by logout-all; a chat ticket carries it (Phase 11). */
  tokenVersion: number;
}

export interface AuthTokens {
  accessToken: string;
  /** Opaque; rotate on every use. */
  refreshToken: string;
  /** Access token lifetime, e.g. "15m". */
  expiresIn: string;
  refreshTokenExpiresAt: string;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  mfaEnabled: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: JwtUserPayload;
    correlationId: string;
  }
}
