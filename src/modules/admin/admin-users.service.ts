/**
 * User management for administrators (Phase 9).
 *
 * Every action needs a reason and is audited. Deactivating or resetting MFA
 * ends the user's sessions at once (tokenVersion and refresh tokens) and
 * drops their cached auth state. An administrator can't deactivate or reset
 * themselves, and the last active administrator can't be deactivated:
 * deactivations are serialised so two admins can't remove each other at the
 * same moment.
 */
import { AuditOutcome, Prisma, UserRole } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import { auditService } from "../../shared/security/audit.service.js";
import { invalidateAuthState } from "../../shared/security/auth-state.js";
import { verifyMfaToken } from "../../shared/security/totp.js";
import { authRepository } from "../auth/auth.repository.js";
import {
  AccountLockedError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/errors/app-error.js";
import { invalidateSearchCache } from "../search/search-cache.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import type {
  AdminResetMfaInput,
  AdminUserActionInput,
  AdminUsersQueryInput,
} from "./admin.schemas.js";

export const adminUserSelect = {
  id: true,
  email: true,
  role: true,
  isActive: true,
  isEmailVerified: true,
  mfaEnabled: true,
  failedLoginAttempts: true,
  lockedUntil: true,
  createdAt: true,
  updatedAt: true,
  profile: { select: { firstName: true, lastName: true } },
  doctor: { select: { id: true, isVerified: true } },
} satisfies Prisma.UserSelect;

export type AdminUserRecord = Prisma.UserGetPayload<{
  select: typeof adminUserSelect;
}>;

const DEACTIVATION_LOCK = "admin-users:deactivation";

/** The list filter for `GET /admin/users`. `now` decides what "locked" means. */
export function adminUsersWhere(
  q: AdminUsersQueryInput,
  now = new Date(),
): Prisma.UserWhereInput {
  const and: Prisma.UserWhereInput[] = [];
  if (q.q) {
    const contains = { contains: q.q, mode: "insensitive" as const };
    and.push({
      OR: [
        { email: contains },
        { profile: { firstName: contains } },
        { profile: { lastName: contains } },
      ],
    });
  }
  if (q.role) and.push({ role: q.role });
  if (q.active !== undefined) and.push({ isActive: q.active });
  if (q.emailVerified !== undefined) {
    and.push({ isEmailVerified: q.emailVerified });
  }
  if (q.locked === true) and.push({ lockedUntil: { gt: now } });
  if (q.locked === false) {
    and.push({ OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }] });
  }
  return and.length > 0 ? { AND: and } : {};
}

export class AdminUsersService {
  private audit(
    adminId: string,
    action: string,
    targetId: string,
    meta: RequestMeta,
    metadata: Record<string, unknown>,
    outcome: AuditOutcome = AuditOutcome.SUCCESS,
  ) {
    return auditService.record({
      actorId: adminId,
      actorRole: UserRole.ADMIN,
      action,
      resourceType: "User",
      resourceId: targetId,
      outcome,
      ...meta,
      metadata,
    });
  }

  /** Active administrators other than `excludeId` (inside the lock). */
  countOtherActiveAdmins(
    tx: Prisma.TransactionClient,
    excludeId: string,
  ): Promise<number> {
    return tx.user.count({
      where: { role: UserRole.ADMIN, isActive: true, id: { not: excludeId } },
    });
  }

  private async load(id: string): Promise<AdminUserRecord> {
    const user = await prisma.user.findUnique({
      where: { id },
      select: adminUserSelect,
    });
    if (!user) throw new NotFoundError("User", id);
    return user;
  }

  async list(q: AdminUsersQueryInput) {
    const where = adminUsersWhere(q);
    const [total, users] = await prisma.$transaction(
      [
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
          select: adminUserSelect,
        }),
      ],
      SNAPSHOT_READ,
    );
    return { total, users };
  }

  get(id: string): Promise<AdminUserRecord> {
    return this.load(id);
  }

  async deactivate(
    adminId: string,
    targetId: string,
    input: AdminUserActionInput,
    meta: RequestMeta = {},
  ): Promise<AdminUserRecord> {
    if (adminId === targetId) {
      throw new ForbiddenError("You can't deactivate your own account");
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${DEACTIVATION_LOCK}))`;
      const target = await tx.user.findUnique({
        where: { id: targetId },
        select: { isActive: true, role: true },
      });
      if (!target) throw new NotFoundError("User", targetId);
      if (!target.isActive) {
        throw new ConflictError("This account is already deactivated");
      }
      if (target.role === UserRole.ADMIN) {
        if ((await this.countOtherActiveAdmins(tx, targetId)) === 0) {
          throw new ConflictError(
            "The last active administrator can't be deactivated",
          );
        }
      }
      await tx.user.update({
        where: { id: targetId },
        data: { isActive: false, tokenVersion: { increment: 1 } },
      });
      await tx.refreshToken.updateMany({
        where: { userId: targetId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
    await invalidateAuthState(targetId);
    await invalidateSearchCache("account deactivated");
    await this.audit(adminId, "ADMIN_USER_DEACTIVATED", targetId, meta, {
      reason: input.reason,
    });
    return this.load(targetId);
  }

  async activate(
    adminId: string,
    targetId: string,
    input: AdminUserActionInput,
    meta: RequestMeta = {},
  ): Promise<AdminUserRecord> {
    await this.load(targetId);
    const { count } = await prisma.user.updateMany({
      where: { id: targetId, isActive: false },
      data: { isActive: true },
    });
    if (count === 0) throw new ConflictError("This account is already active");
    await invalidateAuthState(targetId);
    await invalidateSearchCache("account activated");
    await this.audit(adminId, "ADMIN_USER_ACTIVATED", targetId, meta, {
      reason: input.reason,
    });
    return this.load(targetId);
  }

  /** Clears a lockout and the failed-attempt count. */
  async unlock(
    adminId: string,
    targetId: string,
    input: AdminUserActionInput,
    meta: RequestMeta = {},
  ): Promise<AdminUserRecord> {
    await this.load(targetId);
    const { count } = await prisma.user.updateMany({
      where: { id: targetId, lockedUntil: { gt: new Date() } },
      data: { lockedUntil: null, failedLoginAttempts: 0 },
    });
    if (count === 0) throw new ConflictError("This account is not locked");
    await this.audit(adminId, "ADMIN_USER_UNLOCKED", targetId, meta, {
      reason: input.reason,
    });
    return this.load(targetId);
  }

  /**
   * Turns off another user's MFA (a lost authenticator and no recovery
   * codes). The administrator proves presence with a fresh code from their
   * own authenticator; a wrong code counts towards their own lockout.
   */
  async resetMfa(
    adminId: string,
    targetId: string,
    input: AdminResetMfaInput,
    meta: RequestMeta = {},
  ): Promise<AdminUserRecord> {
    if (adminId === targetId) {
      throw new ForbiddenError(
        "Reset your own MFA with /auth/mfa/setup, not the admin endpoint",
      );
    }
    const admin = await prisma.user.findUnique({
      where: { id: adminId },
      select: { mfaSecret: true, lockedUntil: true },
    });
    // Without this a stolen session could keep guessing codes.
    if (admin?.lockedUntil && admin.lockedUntil > new Date()) {
      throw new AccountLockedError(
        "Too many wrong codes. Your account is temporarily locked; try again later.",
      );
    }
    if (
      !admin?.mfaSecret ||
      !verifyMfaToken(input.totpToken, admin.mfaSecret)
    ) {
      const { failedLoginAttempts } =
        await authRepository.recordFailedAttempt(adminId);
      await this.audit(
        adminId,
        "ADMIN_USER_MFA_RESET_DENIED",
        targetId,
        meta,
        { attempts: failedLoginAttempts },
        AuditOutcome.FAILURE,
      );
      throw new ForbiddenError("Invalid code from your authenticator");
    }

    await this.load(targetId);
    const reset = await prisma.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: { id: targetId, mfaEnabled: true },
        data: {
          mfaEnabled: false,
          mfaSecret: null,
          mfaPendingSecret: null,
          mfaRecoveryCodes: [],
          tokenVersion: { increment: 1 },
        },
      });
      if (count === 0) return false;
      await tx.refreshToken.updateMany({
        where: { userId: targetId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return true;
    });
    if (!reset) {
      throw new ConflictError("MFA is not enabled on this account");
    }
    await invalidateAuthState(targetId);
    await this.audit(adminId, "ADMIN_USER_MFA_RESET", targetId, meta, {
      reason: input.reason,
    });
    return this.load(targetId);
  }
}

export const adminUsersService = new AdminUsersService();
