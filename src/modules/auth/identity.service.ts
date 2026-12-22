/**
 * Identity flows (Phase 9): email verification and passwords.
 *
 * Tokens sent by email are random 256-bit values; only their SHA-256 digest
 * is stored. Each is single-use (a conditional UPDATE consumes it, so two
 * concurrent requests can't both succeed), expires, and is replaced when a
 * new one is issued for the same purpose.
 */
import { AuditOutcome, UserTokenPurpose, type User } from "@prisma/client";
import { env } from "../../config/environment.js";
import { hashPassword, verifyPassword } from "../../shared/security/hash.js";
import {
  generateOpaqueToken,
  sha256Hex,
} from "../../shared/security/tokens.js";
import { invalidateAuthState } from "../../shared/security/auth-state.js";
import { auditService } from "../../shared/security/audit.service.js";
import { hitWindow } from "../../shared/security/rate-window.js";
import { sendEmailNotification } from "../../shared/notifications/email-notifier.js";
import {
  AccountLockedError,
  AppError,
  ConflictError,
  InvalidActionTokenError,
  NotFoundError,
  PasswordReusedError,
  TooManyRequestsError,
} from "../../shared/errors/app-error.js";
import {
  identityRepository,
  type IdentityRepository,
  type TokenUser,
} from "./identity.repository.js";
import { notificationsService } from "../notifications/notifications.service.js";
import { authRepository, type AuthRepository } from "./auth.repository.js";
import { startSession, type RequestContext } from "./session.js";
import type { AuthTokens } from "../../shared/types/auth.types.js";

/** A password can't be one of the account's last 5 passwords (decision D9). */
export const PASSWORD_HISTORY_DEPTH = 5;
/** At most this many verification emails per user per hour... */
export const VERIFICATION_RESEND_MAX_PER_HOUR = 5;
/** ...and at least this long between two of them. */
export const VERIFICATION_RESEND_COOLDOWN_SEC = 60;

/** Where an emailed link lands: a page of the web app, with the token. */
export function actionLink(path: string, token: string): string {
  return `${env.APP_PUBLIC_URL}${path}?token=${encodeURIComponent(token)}`;
}

function firstNameOf(user: Pick<TokenUser, "profile">): string {
  return user.profile?.firstName?.trim() || "there";
}

/**
 * The hashes a new password must not match: the current one and the newest
 * history entries, at most PASSWORD_HISTORY_DEPTH in all. Accounts created
 * before the history existed are still protected against the current one.
 */
export function reuseCandidates(
  currentHash: string,
  history: string[],
  depth = PASSWORD_HISTORY_DEPTH,
): string[] {
  const list = history[0] === currentHash ? history : [currentHash, ...history];
  return list.slice(0, depth);
}

export class IdentityService {
  constructor(
    private repo: IdentityRepository = identityRepository,
    private authRepo: AuthRepository = authRepository,
  ) {}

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

  /** Throws PasswordReusedError when `password` matches a recent password. */
  private async assertNotReused(
    user: Pick<TokenUser, "id" | "passwordHash">,
    password: string,
  ) {
    const history = await this.repo.recentPasswordHashes(
      user.id,
      PASSWORD_HISTORY_DEPTH,
    );
    for (const hash of reuseCandidates(user.passwordHash, history)) {
      if (await verifyPassword(password, hash)) {
        throw new PasswordReusedError(
          `Choose a password you have not used for your last ${PASSWORD_HISTORY_DEPTH} passwords.`,
        );
      }
    }
  }

  /**
   * Loads a usable token for `purpose`. Any problem is the same 400 for the
   * caller; the audit row records which one, against the token's owner when
   * the token is known.
   */
  private async loadToken(
    token: string,
    purpose: UserTokenPurpose,
    failureAction: string,
    ctx: RequestContext,
  ) {
    const record = await this.repo.findToken(sha256Hex(token));
    const reason = !record
      ? "unknown token"
      : record.purpose !== purpose
        ? "wrong purpose"
        : record.usedAt !== null
          ? "token already used"
          : record.expiresAt <= new Date()
            ? "token expired"
            : !record.user.isActive
              ? "account disabled"
              : null;
    if (reason) {
      await this.audit(
        ctx,
        record?.user ?? null,
        failureAction,
        AuditOutcome.FAILURE,
        {
          reason,
        },
      );
      throw new InvalidActionTokenError();
    }
    return record!;
  }

  // ---- email verification -------------------------------------------------

  /** Issues a verification token and queues the email. Returns true if queued. */
  async sendVerificationEmail(
    user: Pick<TokenUser, "id" | "email" | "profile">,
  ): Promise<boolean> {
    const { token, tokenHash } = generateOpaqueToken();
    const ttlHours = env.EMAIL_VERIFICATION_TTL_HOURS;
    const record = await this.repo.issueToken({
      userId: user.id,
      purpose: UserTokenPurpose.EMAIL_VERIFICATION,
      tokenHash,
      expiresAt: new Date(Date.now() + ttlHours * 3600_000),
    });
    return sendEmailNotification({
      to: user.email,
      template: "email-verification",
      vars: {
        firstName: firstNameOf(user),
        verifyUrl: actionLink("/verify-email", token),
        expiresInHours: ttlHours,
      },
      jobId: `verify-email.${record.id}`,
    });
  }

  async verifyEmail(token: string, ctx: RequestContext = {}) {
    const record = await this.loadToken(
      token,
      UserTokenPurpose.EMAIL_VERIFICATION,
      "AUTH_EMAIL_VERIFY_FAILED",
      ctx,
    );

    const consumed = await this.repo.transaction(async (tx) => {
      if (!(await this.repo.consumeToken(record.id, tx))) return false;
      await this.repo.markEmailVerified(record.userId, tx);
      return true;
    });
    if (!consumed) {
      await this.audit(
        ctx,
        record.user,
        "AUTH_EMAIL_VERIFY_FAILED",
        AuditOutcome.FAILURE,
        {
          reason: "token already used",
        },
      );
      throw new InvalidActionTokenError();
    }

    await invalidateAuthState(record.userId);
    await this.audit(
      ctx,
      record.user,
      "AUTH_EMAIL_VERIFIED",
      AuditOutcome.SUCCESS,
    );
    return { emailVerified: true as const };
  }

  /**
   * Sends a new link to a signed-in user whose email is not verified yet.
   * At most VERIFICATION_RESEND_MAX_PER_HOUR an hour and one per
   * VERIFICATION_RESEND_COOLDOWN_SEC.
   */
  async resendVerification(userId: string, ctx: RequestContext = {}) {
    const user = await this.repo.findUserById(userId);
    if (!user) throw new NotFoundError("User", userId);
    if (user.isEmailVerified) {
      throw new ConflictError("Your email address is already verified");
    }

    const cooldown = await hitWindow(
      `verify-email:cooldown:${userId}`,
      1,
      VERIFICATION_RESEND_COOLDOWN_SEC,
    );
    const hourly = cooldown.allowed
      ? await hitWindow(
          `verify-email:hourly:${userId}`,
          VERIFICATION_RESEND_MAX_PER_HOUR,
          3600,
        )
      : cooldown;
    if (!cooldown.allowed || !hourly.allowed) {
      await this.audit(
        ctx,
        user,
        "AUTH_EMAIL_VERIFY_RESEND_LIMITED",
        AuditOutcome.FAILURE,
      );
      throw new TooManyRequestsError(
        `Please wait before asking for another email. Try again in ${Math.max(1, hourly.retryAfterSec)} seconds.`,
      );
    }

    const queued = await this.sendVerificationEmail(user);
    await this.audit(
      ctx,
      user,
      "AUTH_EMAIL_VERIFY_RESENT",
      AuditOutcome.SUCCESS,
      {
        queued,
      },
    );
    return { sent: queued };
  }

  // ---- passwords ----------------------------------------------------------

  /**
   * Starts a password reset. The caller always gets the same answer, so it
   * can't be used to find out which addresses have accounts; only an
   * existing, active account gets an email.
   */
  async forgotPassword(email: string, ctx: RequestContext = {}): Promise<void> {
    const user = await this.repo.findUserByEmail(email);
    if (!user || !user.isActive) return;

    const { token, tokenHash } = generateOpaqueToken();
    const ttlMin = env.PASSWORD_RESET_TTL_MIN;
    const record = await this.repo.issueToken({
      userId: user.id,
      purpose: UserTokenPurpose.PASSWORD_RESET,
      tokenHash,
      expiresAt: new Date(Date.now() + ttlMin * 60_000),
    });
    const queued = await sendEmailNotification({
      to: user.email,
      template: "password-reset",
      vars: {
        firstName: firstNameOf(user),
        resetUrl: actionLink("/reset-password", token),
        expiresInMinutes: ttlMin,
      },
      jobId: `password-reset.${record.id}`,
    });
    await this.audit(
      ctx,
      user,
      "AUTH_PASSWORD_RESET_REQUESTED",
      AuditOutcome.SUCCESS,
      {
        queued,
      },
    );
  }

  /**
   * Sets a new password from an emailed token. Ends every session and clears
   * any lockout. The link also proves the address works, so the email counts
   * as verified. A reused password leaves the token usable for another try.
   */
  async resetPassword(
    input: { token: string; newPassword: string },
    ctx: RequestContext = {},
  ): Promise<void> {
    const record = await this.loadToken(
      input.token,
      UserTokenPurpose.PASSWORD_RESET,
      "AUTH_PASSWORD_RESET_FAILED",
      ctx,
    );

    await this.assertNotReused(record.user, input.newPassword);
    const passwordHash = await hashPassword(input.newPassword);

    const done = await this.repo.transaction(async (tx) => {
      if (!(await this.repo.consumeToken(record.id, tx))) return false;
      await this.repo.setPassword(
        record.userId,
        passwordHash,
        PASSWORD_HISTORY_DEPTH,
        tx,
      );
      await this.repo.markEmailVerified(record.userId, tx);
      await this.repo.deleteUnusedTokens(
        record.userId,
        UserTokenPurpose.PASSWORD_RESET,
        tx,
      );
      return true;
    });
    if (!done) {
      await this.audit(
        ctx,
        record.user,
        "AUTH_PASSWORD_RESET_FAILED",
        AuditOutcome.FAILURE,
        {
          reason: "token already used",
        },
      );
      throw new InvalidActionTokenError();
    }

    await invalidateAuthState(record.userId);
    await this.audit(
      ctx,
      record.user,
      "AUTH_PASSWORD_RESET",
      AuditOutcome.SUCCESS,
    );
    await this.notifyPasswordChanged(
      record.user,
      `password-changed.reset.${record.id}`,
      { userId: record.userId, ref: `reset-${record.id}` },
    );
  }

  /**
   * Changes the password of a signed-in user. A wrong current password counts
   * towards the lockout. Every session ends, including the caller's, which
   * gets a fresh one (same MFA level) in the response.
   */
  async changePassword(
    userId: string,
    input: { currentPassword: string; newPassword: string },
    mfaVerified: boolean,
    ctx: RequestContext = {},
  ): Promise<{ tokens: AuthTokens }> {
    const user = await this.repo.findUserById(userId);
    if (!user) throw new NotFoundError("User", userId);
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new AccountLockedError(
        "Account is temporarily locked due to multiple failed attempts. Try again later.",
      );
    }

    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      const { failedLoginAttempts } =
        await this.authRepo.recordFailedAttempt(userId);
      await this.audit(
        ctx,
        user,
        "AUTH_PASSWORD_CHANGE_FAILED",
        AuditOutcome.FAILURE,
        {
          attempts: failedLoginAttempts,
        },
      );
      throw new AppError(
        400,
        "INVALID_CURRENT_PASSWORD",
        "The current password is incorrect",
      );
    }

    await this.assertNotReused(user, input.newPassword);
    const passwordHash = await hashPassword(input.newPassword);
    const tokenVersion = await this.repo.transaction((tx) =>
      this.repo.setPassword(userId, passwordHash, PASSWORD_HISTORY_DEPTH, tx),
    );
    await invalidateAuthState(userId);
    await this.audit(ctx, user, "AUTH_PASSWORD_CHANGED", AuditOutcome.SUCCESS);
    await this.notifyPasswordChanged(
      user,
      `password-changed.${userId}.${tokenVersion}`,
      { userId, ref: `v${tokenVersion}` },
    );

    const tokens = await startSession(
      this.authRepo,
      { ...user, tokenVersion },
      mfaVerified,
      ctx,
    );
    return { tokens };
  }

  /** The security email (always sent) and the in-app notice (Phase 13). */
  private async notifyPasswordChanged(
    user: Pick<TokenUser, "email" | "profile">,
    jobId: string,
    inApp: { userId: string; ref: string },
  ) {
    await notificationsService.queue({ kind: "password.changed", ...inApp });
    await sendEmailNotification({
      to: user.email,
      template: "password-changed",
      vars: {
        firstName: firstNameOf(user),
        resetUrl: `${env.APP_PUBLIC_URL}/forgot-password`,
      },
      jobId,
    });
  }

  /** Worker maintenance: drops tokens that expired or were used a day ago. */
  async cleanupStaleTokens(now = new Date()): Promise<number> {
    return this.repo.deleteStaleTokens(new Date(now.getTime() - 24 * 3600_000));
  }
}

export const identityService = new IdentityService();
