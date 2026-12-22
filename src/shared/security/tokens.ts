import crypto from "crypto";
import jwt from "jsonwebtoken";
import type { UserRole } from "@prisma/client";
import { durationToSeconds, env } from "../../config/environment.js";

/**
 * Token formats.
 *
 * - Access token: HS256 JWT, `typ: "access"`, audience `amrutam-api`, signed
 *   with JWT_ACCESS_SECRET. Carries `ver` (the user's tokenVersion).
 * - MFA ticket: HS256 JWT, `typ: "mfa_challenge"`, audience `amrutam-mfa`,
 *   signed with the separate JWT_MFA_SECRET, 5 minutes, unique `jti`.
 * - Refresh token: an opaque 256-bit random string. Only its SHA-256 digest
 *   is stored (refresh_tokens.tokenHash).
 *
 * A token of one kind can never be accepted as another: different secrets,
 * audiences and `typ` values are all checked.
 */
export const TOKEN_ISSUER = "amrutam-auth";
const ACCESS_AUDIENCE = "amrutam-api";
const MFA_AUDIENCE = "amrutam-mfa";
const MFA_TICKET_TTL_SEC = 5 * 60;

/** Thrown for any token that is malformed, expired, or of the wrong kind. */
export class InvalidTokenError extends Error {
  constructor(
    message: string,
    public readonly expired = false,
  ) {
    super(message);
    this.name = "InvalidTokenError";
  }
}

export interface AccessTokenClaims {
  userId: string;
  email: string;
  role: UserRole;
  mfaVerified: boolean;
  tokenVersion: number;
}

export function signAccessToken(
  claims: AccessTokenClaims,
  expiresInSec = durationToSeconds(env.JWT_ACCESS_EXPIRY),
): string {
  return jwt.sign(
    {
      typ: "access",
      email: claims.email,
      role: claims.role,
      mfaVerified: claims.mfaVerified,
      ver: claims.tokenVersion,
    },
    env.JWT_ACCESS_SECRET,
    {
      algorithm: "HS256",
      subject: claims.userId,
      audience: ACCESS_AUDIENCE,
      issuer: TOKEN_ISSUER,
      expiresIn: expiresInSec,
    },
  );
}

function verifyJwt(
  token: string,
  secret: string,
  audience: string,
): jwt.JwtPayload {
  try {
    const decoded = jwt.verify(token, secret, {
      algorithms: ["HS256"],
      audience,
      issuer: TOKEN_ISSUER,
    });
    if (typeof decoded === "string") {
      throw new InvalidTokenError("Malformed token");
    }
    return decoded;
  } catch (err) {
    if (err instanceof InvalidTokenError) throw err;
    if (err instanceof jwt.TokenExpiredError) {
      throw new InvalidTokenError("Token has expired", true);
    }
    throw new InvalidTokenError("Invalid token");
  }
}

export function verifyAccessToken(token: string): AccessTokenClaims {
  const p = verifyJwt(token, env.JWT_ACCESS_SECRET, ACCESS_AUDIENCE);
  if (
    p.typ !== "access" ||
    typeof p.sub !== "string" ||
    typeof p.email !== "string" ||
    typeof p.role !== "string" ||
    typeof p.ver !== "number"
  ) {
    throw new InvalidTokenError("Not an access token");
  }
  return {
    userId: p.sub,
    email: p.email,
    role: p.role as UserRole,
    mfaVerified: p.mfaVerified === true,
    tokenVersion: p.ver,
  };
}

export interface MfaTicketClaims {
  userId: string;
  /** Unique per ticket; keys the attempt counter and one-time use. */
  ticketId: string;
}

export function signMfaTicket(userId: string): string {
  return jwt.sign({ typ: "mfa_challenge" }, env.JWT_MFA_SECRET, {
    algorithm: "HS256",
    subject: userId,
    audience: MFA_AUDIENCE,
    issuer: TOKEN_ISSUER,
    expiresIn: MFA_TICKET_TTL_SEC,
    jwtid: crypto.randomUUID(),
  });
}

export function verifyMfaTicket(ticket: string): MfaTicketClaims {
  const p = verifyJwt(ticket, env.JWT_MFA_SECRET, MFA_AUDIENCE);
  if (
    p.typ !== "mfa_challenge" ||
    typeof p.sub !== "string" ||
    typeof p.jti !== "string"
  ) {
    throw new InvalidTokenError("Not an MFA ticket");
  }
  return { userId: p.sub, ticketId: p.jti };
}

export const MFA_TICKET_LIFETIME_SEC = MFA_TICKET_TTL_SEC;

/** SHA-256 hex digest, used for refresh tokens. */
export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * A random 256-bit token (base64url, 43 characters) and its SHA-256 digest.
 * Only the digest is stored, so a database leak does not leak usable tokens.
 */
export function generateOpaqueToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, tokenHash: sha256Hex(token) };
}

export function generateRefreshToken(): { token: string; tokenHash: string } {
  return generateOpaqueToken();
}

export function refreshTokenExpiry(from = new Date()): Date {
  return new Date(
    from.getTime() + durationToSeconds(env.JWT_REFRESH_EXPIRY) * 1000,
  );
}
