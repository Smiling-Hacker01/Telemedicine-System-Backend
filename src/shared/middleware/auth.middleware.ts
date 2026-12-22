import { FastifyRequest, FastifyReply } from "fastify";
import { UserRole } from "@prisma/client";
import {
  AppError,
  EmailNotVerifiedError,
  ForbiddenError,
  MfaRequiredError,
  UnauthorizedError,
} from "../errors/app-error.js";
import { InvalidTokenError, verifyAccessToken } from "../security/tokens.js";
import { getAuthState } from "../security/auth-state.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /**
     * Lets an ADMIN whose session has not completed MFA use this route. Only
     * for the routes needed to enrol in MFA (me, mfa/setup, mfa/verify, logout).
     */
    allowAdminWithoutMfa?: boolean;
  }
}

/**
 * Verifies the Bearer access token and the user's current state:
 * 1. the token is a valid, unexpired *access* token (not an MFA ticket);
 * 2. the user still exists, is active, and the token's version matches
 *    (logout-all bumps the version);
 * 3. the role comes from the database, so role changes apply immediately;
 * 4. administrators need an MFA-verified session.
 *
 * Database failures propagate as 500s; only token problems are 401s.
 */
export async function authenticateToken(
  request: FastifyRequest,
  _reply: FastifyReply,
) {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new UnauthorizedError("Missing or malformed Authorization header");
  }

  const token = authHeader.substring(7).trim();
  if (!token) {
    throw new UnauthorizedError("Empty Bearer token provided");
  }

  let claims;
  try {
    claims = verifyAccessToken(token);
  } catch (err) {
    if (err instanceof InvalidTokenError) {
      if (err.expired) {
        throw new AppError(401, "TOKEN_EXPIRED", "Access token has expired");
      }
      throw new UnauthorizedError("Invalid access token");
    }
    throw err;
  }

  const state = await getAuthState(claims.userId);
  if (!state || !state.isActive || state.tokenVersion !== claims.tokenVersion) {
    throw new UnauthorizedError("This session is no longer valid");
  }

  request.user = {
    userId: claims.userId,
    email: claims.email,
    role: state.role,
    mfaVerified: claims.mfaVerified,
    emailVerified: state.isEmailVerified,
    tokenVersion: state.tokenVersion,
  };

  if (
    state.role === UserRole.ADMIN &&
    !claims.mfaVerified &&
    request.routeOptions.config?.allowAdminWithoutMfa !== true
  ) {
    throw new MfaRequiredError(
      "Administrators must sign in with multi-factor authentication. Enrol at /auth/mfa/setup if you have not yet.",
    );
  }
}

export function requireRoles(allowedRoles: UserRole[]) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!request.user) {
      throw new UnauthorizedError("User authentication context is missing");
    }

    if (!allowedRoles.includes(request.user.role)) {
      throw new ForbiddenError(
        `Access restricted to roles: [${allowedRoles.join(", ")}]`,
      );
    }
  };
}

/**
 * Blocks callers who have not verified their email address yet (Phase 9):
 * patients can't book and doctors can't submit credentials until they do.
 * Runs after authenticateToken; the state comes from the database (cached
 * briefly and invalidated when the email is verified).
 */
export async function requireVerifiedEmail(
  request: FastifyRequest,
  _reply: FastifyReply,
) {
  if (!request.user) {
    throw new UnauthorizedError("User authentication context is missing");
  }
  if (!request.user.emailVerified) {
    throw new EmailNotVerifiedError();
  }
}
