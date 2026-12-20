import crypto from "crypto";
import { AuditOutcome, User, UserRole } from "@prisma/client";
import { env } from "../../config/environment.js";
import { authRepository, AuthRepository } from "./auth.repository.js";
import { hashPassword, verifyPassword } from "../../shared/security/hash.js";
import {
  generateMfaSecret,
  verifyMfaToken,
} from "../../shared/security/totp.js";
import {
  generateRecoveryCodes,
  hashRecoveryCode,
} from "../../shared/security/recovery-codes.js";
import {
  InvalidTokenError,
  generateRefreshToken,
  refreshTokenExpiry,
  sha256Hex,
  signAccessToken,
  signMfaTicket,
  verifyMfaTicket,
} from "../../shared/security/tokens.js";
import { invalidateAuthState } from "../../shared/security/auth-state.js";
import { auditService } from "../../shared/security/audit.service.js";
import {
  AccountDisabledError,
  AccountLockedError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import {
  MAX_MFA_FAILURES_PER_TICKET,
  consumeTicket,
  isTicketBurned,
  recordTicketFailure,
} from "./mfa-ticket-guard.js";
import type {
  DisableMfaInput,
  LoginUserInput,
  MfaLoginInput,
  MfaRecoveryLoginInput,
  RegisterUserInput,
  SetupMfaInput,
  VerifyMfaInput,
} from "./auth.schemas.js";
import type { AuthTokens } from "../../shared/types/auth.types.js";

/** Who is calling, for audit records and refresh-token metadata. */
export interface RequestContext {
  ip?: string;
  userAgent?: string;
  correlationId?: string;
}

type UserLike = Pick<User, "id" | "email" | "role" | "tokenVersion"> & {
  profile?: { firstName: string; lastName: string } | null;
  mfaEnabled?: boolean;
};

/** A bcrypt hash of a random password, for constant-time "no such user". */
let dummyHashPromise: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  dummyHashPromise ??= hashPassword(crypto.randomBytes(16).toString("hex"));
  return dummyHashPromise;
}

const INVALID_CREDENTIALS = "Invalid email or password";
const INVALID_TICKET = "Invalid or expired MFA ticket";

export class AuthService {
  constructor(private repo: AuthRepository = authRepository) {}

  // ---- helpers ------------------------------------------------------------

  private publicUser(user: UserLike) {
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      firstName: user.profile?.firstName,
      lastName: user.profile?.lastName,
      mfaEnabled: user.mfaEnabled ?? false,
    };
  }

  private audit(
    ctx: RequestContext,
    user: Pick<User, "id" | "role"> | null,
    action: string,
    outcome: AuditOutcome,
    metadata?: Record<string, unknown>,
  ) {
    return auditService.record({
      actorId: user?.id,
      actorRole: user?.role,
      action,
      resourceType: "User",
      resourceId: user?.id,
      outcome,
      ipAddress: ctx.ip,
      userAgent: ctx.userAgent,
      correlationId: ctx.correlationId,
      metadata,
    });
  }

  /**
   * Starts a new session: an access token plus a refresh token in a new
   * family. Rotation (refreshToken) continues the existing family instead.
   */
  private async issueSession(
    user: UserLike,
    mfaVerified: boolean,
    ctx: RequestContext,
  ): Promise<AuthTokens> {
    const { token, tokenHash } = generateRefreshToken();
    const expiresAt = refreshTokenExpiry();
    await this.repo.createRefreshToken({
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

  private assertNotLocked(user: Pick<User, "lockedUntil">) {
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const minutes = Math.ceil(
        (user.lockedUntil.getTime() - Date.now()) / 60_000,
      );
      throw new AccountLockedError(
        `Account is temporarily locked due to multiple failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      );
    }
  }

  /** Counts a failed credential (password, TOTP or recovery code). */
  private async recordFailure(
    user: Pick<User, "id" | "role">,
    action: string,
    ctx: RequestContext,
  ) {
    const { failedLoginAttempts, lockedUntil } =
      await this.repo.recordFailedAttempt(user.id);
    await this.audit(ctx, user, action, AuditOutcome.FAILURE, {
      attempts: failedLoginAttempts,
      locked: lockedUntil !== null && lockedUntil > new Date(),
    });
  }

  /** Verifies an MFA ticket and loads its user for a second-factor login. */
  private async openMfaChallenge(ticket: string, ctx: RequestContext) {
    let claims;
    try {
      claims = verifyMfaTicket(ticket);
    } catch (err) {
      if (err instanceof InvalidTokenError) {
        throw new UnauthorizedError(INVALID_TICKET);
      }
      throw err;
    }

    if (await isTicketBurned(claims.ticketId)) {
      throw new UnauthorizedError(
        "This MFA ticket can no longer be used. Please sign in again.",
      );
    }

    const user = await this.repo.findById(claims.userId);
    if (!user || !user.mfaEnabled || !user.mfaSecret) {
      throw new UnauthorizedError(INVALID_TICKET);
    }
    if (!user.isActive) {
      await this.audit(
        ctx,
        user,
        "AUTH_MFA_LOGIN_BLOCKED_INACTIVE",
        AuditOutcome.FAILURE,
      );
      throw new AccountDisabledError();
    }
    this.assertNotLocked(user);
    return { user, ticketId: claims.ticketId };
  }

  private async failMfaAttempt(
    user: Pick<User, "id" | "role">,
    ticketId: string,
    action: string,
    ctx: RequestContext,
  ) {
    const failures = await recordTicketFailure(ticketId);
    await this.recordFailure(user, action, ctx);
    if (failures >= MAX_MFA_FAILURES_PER_TICKET) {
      await this.audit(
        ctx,
        user,
        "AUTH_MFA_TICKET_BURNED",
        AuditOutcome.FAILURE,
      );
    }
  }

  /** Only the request that consumes the ticket may complete the login. */
  private async completeMfaLogin(
    user: UserLike & Pick<User, "isActive">,
    ticketId: string,
    action: string,
    ctx: RequestContext,
    metadata?: Record<string, unknown>,
  ) {
    if (!(await consumeTicket(ticketId))) {
      throw new UnauthorizedError(
        "This MFA ticket has already been used. Please sign in again.",
      );
    }
    await this.repo.resetFailedLogin(user.id);
    await this.audit(ctx, user, action, AuditOutcome.SUCCESS, metadata);
    const tokens = await this.issueSession(user, true, ctx);
    return { user: this.publicUser({ ...user, mfaEnabled: true }), tokens };
  }

  // ---- registration & password login -------------------------------------

  async register(input: RegisterUserInput, ctx: RequestContext = {}) {
    const existing = await this.repo.findByEmail(input.email);
    if (existing) {
      await this.audit(
        ctx,
        null,
        "AUTH_REGISTER_FAILED_DUPLICATE",
        AuditOutcome.FAILURE,
        { email: input.email },
      );
      throw new ConflictError(
        "An account with this email address already exists",
      );
    }

    const passwordHash = await hashPassword(input.password);
    const user = await this.repo.createUser({
      email: input.email,
      passwordHash,
      role: input.role,
      firstName: input.firstName,
      lastName: input.lastName,
      phone: input.phone,
    });

    await this.audit(ctx, user, "AUTH_REGISTER_SUCCESS", AuditOutcome.SUCCESS);
    const tokens = await this.issueSession(user, false, ctx);
    return { user: this.publicUser(user), tokens };
  }

  async login(input: LoginUserInput, ctx: RequestContext = {}) {
    const user = await this.repo.findByEmail(input.email);
    if (!user) {
      // Same bcrypt cost as a real check, so timing does not reveal accounts.
      await verifyPassword(input.password, await dummyHash());
      throw new UnauthorizedError(INVALID_CREDENTIALS);
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit(
        ctx,
        user,
        "AUTH_LOGIN_BLOCKED_LOCKED_ACCOUNT",
        AuditOutcome.FAILURE,
      );
      this.assertNotLocked(user);
    }

    if (!(await verifyPassword(input.password, user.passwordHash))) {
      await this.recordFailure(user, "AUTH_LOGIN_FAILED_CREDENTIALS", ctx);
      throw new UnauthorizedError(INVALID_CREDENTIALS);
    }

    // Checked after the password so it cannot be used to probe for accounts.
    if (!user.isActive) {
      await this.audit(
        ctx,
        user,
        "AUTH_LOGIN_BLOCKED_INACTIVE",
        AuditOutcome.FAILURE,
      );
      throw new AccountDisabledError();
    }

    if (user.mfaEnabled) {
      // The failure counter is reset only after the second factor succeeds,
      // so wrong MFA codes keep counting towards the lockout.
      await this.audit(
        ctx,
        user,
        "AUTH_MFA_CHALLENGE_ISSUED",
        AuditOutcome.SUCCESS,
      );
      return {
        mfaRequired: true as const,
        mfaTicket: signMfaTicket(user.id),
        user: { id: user.id, email: user.email, role: user.role },
      };
    }

    await this.repo.resetFailedLogin(user.id);
    await this.audit(ctx, user, "AUTH_LOGIN_SUCCESS", AuditOutcome.SUCCESS);
    const tokens = await this.issueSession(user, false, ctx);
    return {
      mfaRequired: false as const,
      user: this.publicUser(user),
      tokens,
      ...(user.role === UserRole.ADMIN
        ? {
            notice:
              "Administrators must enable multi-factor authentication before using admin features.",
          }
        : {}),
    };
  }

  // ---- second factor -----------------------------------------------------

  async verifyMfaLogin(input: MfaLoginInput, ctx: RequestContext = {}) {
    const { user, ticketId } = await this.openMfaChallenge(
      input.mfaTicket,
      ctx,
    );

    if (!verifyMfaToken(input.totpToken, user.mfaSecret!)) {
      await this.failMfaAttempt(user, ticketId, "AUTH_MFA_VERIFY_FAILED", ctx);
      throw new UnauthorizedError("Invalid TOTP verification code");
    }

    return this.completeMfaLogin(user, ticketId, "AUTH_MFA_LOGIN_SUCCESS", ctx);
  }

  async loginWithRecoveryCode(
    input: MfaRecoveryLoginInput,
    ctx: RequestContext = {},
  ) {
    const { user, ticketId } = await this.openMfaChallenge(
      input.mfaTicket,
      ctx,
    );

    const consumed = await this.repo.consumeRecoveryCode(
      user.id,
      hashRecoveryCode(input.recoveryCode),
    );
    if (!consumed) {
      await this.failMfaAttempt(
        user,
        ticketId,
        "AUTH_MFA_RECOVERY_CODE_INVALID",
        ctx,
      );
      throw new UnauthorizedError("Invalid recovery code");
    }

    const remaining = await this.repo.countRecoveryCodes(user.id);
    const result = await this.completeMfaLogin(
      user,
      ticketId,
      "AUTH_MFA_RECOVERY_LOGIN_SUCCESS",
      ctx,
      { remainingCodesCount: remaining },
    );
    return { ...result, remainingRecoveryCodes: remaining };
  }

  // ---- MFA enrolment -----------------------------------------------------

  /**
   * Starts (or restarts) enrolment. Only the *pending* secret is written, so
   * an abandoned setup never breaks a working authenticator (QA-11). When MFA
   * is already on, a code from the current authenticator is required.
   */
  async setupMfa(
    userId: string,
    input: SetupMfaInput,
    ctx: RequestContext = {},
  ) {
    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundError("User", userId);

    if (user.mfaEnabled) {
      if (
        !input.totpToken ||
        !user.mfaSecret ||
        !verifyMfaToken(input.totpToken, user.mfaSecret)
      ) {
        await this.audit(
          ctx,
          user,
          "AUTH_MFA_RESETUP_DENIED",
          AuditOutcome.FAILURE,
        );
        throw new ForbiddenError(
          "MFA is already enabled. Provide a current totpToken to enrol a new authenticator.",
        );
      }
    }

    const secret = generateMfaSecret(user.email);
    await this.repo.setPendingMfaSecret(userId, secret.encryptedSecret);
    await this.audit(ctx, user, "AUTH_MFA_SETUP_STARTED", AuditOutcome.SUCCESS);
    return { secret: secret.secretBase32, uri: secret.uri };
  }

  /**
   * Confirms enrolment with a code from the new authenticator, activates it,
   * and returns fresh recovery codes (shown once) plus an MFA-verified
   * session, so an administrator can continue straight away.
   */
  async verifyAndEnableMfa(
    userId: string,
    input: VerifyMfaInput,
    ctx: RequestContext = {},
  ) {
    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundError("User", userId);
    if (!user.mfaPendingSecret) {
      throw new ValidationError(
        "No MFA enrolment in progress. Call /auth/mfa/setup first.",
      );
    }
    if (!verifyMfaToken(input.token, user.mfaPendingSecret)) {
      throw new ValidationError("Invalid 6-digit TOTP verification code");
    }

    const { codes, hashes } = generateRecoveryCodes();
    const activated = await this.repo.activatePendingMfa(
      userId,
      user.mfaPendingSecret,
      hashes,
    );
    if (!activated) {
      throw new ConflictError(
        "MFA enrolment changed while verifying. Start again with /auth/mfa/setup.",
      );
    }

    await this.audit(ctx, user, "AUTH_MFA_ENABLED", AuditOutcome.SUCCESS);
    const tokens = await this.issueSession(user, true, ctx);
    return { mfaEnabled: true, recoveryCodes: codes, tokens };
  }

  async disableMfa(
    userId: string,
    input: DisableMfaInput,
    ctx: RequestContext = {},
  ) {
    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundError("User", userId);
    if (user.role === UserRole.ADMIN) {
      throw new ForbiddenError("Administrators cannot disable MFA");
    }
    if (!user.mfaEnabled || !user.mfaSecret) {
      throw new ValidationError("MFA is not enabled on this account");
    }
    const passwordOk = await verifyPassword(input.password, user.passwordHash);
    const totpOk = verifyMfaToken(input.totpToken, user.mfaSecret);
    if (!passwordOk || !totpOk) {
      await this.recordFailure(user, "AUTH_MFA_DISABLE_FAILED", ctx);
      throw new UnauthorizedError("Invalid password or TOTP code");
    }

    await this.repo.disableMfa(userId);
    await this.audit(ctx, user, "AUTH_MFA_DISABLED", AuditOutcome.SUCCESS);
    return { mfaEnabled: false };
  }

  // ---- refresh & logout --------------------------------------------------

  /**
   * Rotates a refresh token. Presenting a token that was already rotated or
   * revoked means it was copied: the whole family is revoked (QA-40).
   * Only token problems become 401; database failures propagate as 500s.
   */
  async refreshToken(
    presented: string,
    ctx: RequestContext = {},
  ): Promise<AuthTokens> {
    const record = await this.repo.findRefreshTokenByHash(sha256Hex(presented));
    if (!record) {
      throw new UnauthorizedError("Invalid or expired refresh token");
    }

    if (record.revokedAt) {
      const revoked = await this.repo.revokeFamily(record.familyId);
      await this.audit(
        ctx,
        record.user,
        "AUTH_REFRESH_TOKEN_REUSE_DETECTED",
        AuditOutcome.FAILURE,
        { familyId: record.familyId, revokedTokens: revoked },
      );
      throw new UnauthorizedError("Invalid or expired refresh token");
    }

    if (record.expiresAt <= new Date()) {
      throw new UnauthorizedError("Invalid or expired refresh token");
    }

    if (!record.user.isActive) {
      await this.repo.revokeFamily(record.familyId);
      throw new UnauthorizedError("Invalid or expired refresh token");
    }

    const { token, tokenHash } = generateRefreshToken();
    const newId = crypto.randomUUID();
    const expiresAt = refreshTokenExpiry();
    const rotated = await this.repo.transaction(async (tx) => {
      // Conditional revoke: of two concurrent refreshes only one wins.
      if (!(await this.repo.revokeIfActive(record.id, newId, tx))) {
        return false;
      }
      await this.repo.createRefreshToken(
        {
          id: newId,
          userId: record.userId,
          familyId: record.familyId,
          tokenHash,
          mfaVerified: record.mfaVerified,
          expiresAt,
          ipAddress: ctx.ip,
          userAgent: ctx.userAgent?.slice(0, 500),
        },
        tx,
      );
      return true;
    });

    if (!rotated) {
      await this.repo.revokeFamily(record.familyId);
      await this.audit(
        ctx,
        record.user,
        "AUTH_REFRESH_TOKEN_REUSE_DETECTED",
        AuditOutcome.FAILURE,
        { familyId: record.familyId, concurrent: true },
      );
      throw new UnauthorizedError("Invalid or expired refresh token");
    }

    return {
      accessToken: signAccessToken({
        userId: record.user.id,
        email: record.user.email,
        role: record.user.role,
        mfaVerified: record.mfaVerified,
        tokenVersion: record.user.tokenVersion,
      }),
      refreshToken: token,
      expiresIn: env.JWT_ACCESS_EXPIRY,
      refreshTokenExpiresAt: expiresAt.toISOString(),
    };
  }

  /** Ends the session the refresh token belongs to. Idempotent. */
  async logout(presented: string, ctx: RequestContext = {}) {
    const record = await this.repo.findRefreshTokenByHash(sha256Hex(presented));
    if (!record) return;
    await this.repo.revokeFamily(record.familyId);
    await this.audit(ctx, record.user, "AUTH_LOGOUT", AuditOutcome.SUCCESS);
  }

  /** Ends every session: revokes refresh tokens and invalidates access tokens. */
  async logoutAll(userId: string, ctx: RequestContext = {}) {
    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundError("User", userId);
    await this.repo.bumpTokenVersion(userId);
    const revoked = await this.repo.revokeAllForUser(userId);
    await invalidateAuthState(userId);
    await this.audit(ctx, user, "AUTH_LOGOUT_ALL", AuditOutcome.SUCCESS, {
      revokedTokens: revoked,
    });
  }

  async getCurrentUser(userId: string) {
    const user = await this.repo.findById(userId);
    if (!user) throw new NotFoundError("User", userId);

    return {
      id: user.id,
      email: user.email,
      role: user.role,
      isActive: user.isActive,
      mfaEnabled: user.mfaEnabled,
      profile: user.profile,
      doctor: user.doctor,
    };
  }
}

export const authService = new AuthService();
