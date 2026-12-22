import { Prisma, RefreshToken, User, UserRole } from "@prisma/client";
import { prisma } from "../../config/database.js";

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_MINUTES = 15;

type UserWithProfile = User & {
  profile: Prisma.ProfileGetPayload<object> | null;
};
type UserWithProfileAndDoctor = UserWithProfile & {
  doctor: Prisma.DoctorGetPayload<object> | null;
};

export interface NewRefreshToken {
  id?: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  mfaVerified: boolean;
  expiresAt: Date;
  ipAddress?: string;
  userAgent?: string;
}

type Tx = Prisma.TransactionClient;

export class AuthRepository {
  async findByEmail(email: string): Promise<UserWithProfile | null> {
    return prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: { profile: true },
    });
  }

  async findById(id: string): Promise<UserWithProfileAndDoctor | null> {
    return prisma.user.findUnique({
      where: { id },
      include: { profile: true, doctor: true },
    });
  }

  async createUser(data: {
    email: string;
    passwordHash: string;
    role: UserRole;
    firstName: string;
    lastName: string;
    phone?: string;
  }): Promise<UserWithProfile> {
    return prisma.user.create({
      data: {
        email: data.email.toLowerCase(),
        passwordHash: data.passwordHash,
        role: data.role,
        // The first entry of the reuse history (decision D9).
        passwordHistory: { create: { passwordHash: data.passwordHash } },
        profile: {
          create: {
            firstName: data.firstName,
            lastName: data.lastName,
            phone: data.phone,
          },
        },
      },
      include: { profile: true },
    });
  }

  /**
   * Counts one failed attempt atomically. Every expression reads only the
   * target row, so concurrent failures serialise on the row lock and none
   * are lost (an UPDATE ... FROM subquery could use a stale count). An
   * expired lockout starts a fresh count at 1 (QA-12); reaching
   * MAX_FAILED_ATTEMPTS locks the account for LOCKOUT_MINUTES.
   */
  async recordFailedAttempt(
    id: string,
  ): Promise<{ failedLoginAttempts: number; lockedUntil: Date | null }> {
    const rows = await prisma.$queryRaw<
      { failedLoginAttempts: number; lockedUntil: Date | null }[]
    >`
      UPDATE "users" SET
        "failedLoginAttempts" = CASE
          WHEN "lockedUntil" IS NOT NULL AND "lockedUntil" <= now() THEN 1
          ELSE "failedLoginAttempts" + 1
        END,
        "lockedUntil" = CASE
          WHEN (CASE
                  WHEN "lockedUntil" IS NOT NULL AND "lockedUntil" <= now() THEN 1
                  ELSE "failedLoginAttempts" + 1
                END) >= ${MAX_FAILED_ATTEMPTS}::int
            THEN now() + make_interval(mins => ${LOCKOUT_MINUTES}::int)
          WHEN "lockedUntil" IS NOT NULL AND "lockedUntil" <= now() THEN NULL
          ELSE "lockedUntil"
        END,
        "updatedAt" = now()
      WHERE id = ${id}::uuid
      RETURNING "failedLoginAttempts", "lockedUntil"`;
    return rows[0] ?? { failedLoginAttempts: 0, lockedUntil: null };
  }

  async resetFailedLogin(id: string): Promise<void> {
    await prisma.user.update({
      where: { id },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });
  }

  async setPendingMfaSecret(id: string, encryptedSecret: string) {
    await prisma.user.update({
      where: { id },
      data: { mfaPendingSecret: encryptedSecret },
    });
  }

  /**
   * Promotes the pending secret to active and stores new recovery-code
   * digests. Conditional on the pending secret being the one that was just
   * verified, so a concurrent /mfa/setup cannot be activated by mistake.
   * Returns false if the pending secret changed in between.
   */
  async activatePendingMfa(
    id: string,
    verifiedPendingSecret: string,
    recoveryCodeHashes: string[],
  ): Promise<boolean> {
    const result = await prisma.user.updateMany({
      where: { id, mfaPendingSecret: verifiedPendingSecret },
      data: {
        mfaEnabled: true,
        mfaSecret: verifiedPendingSecret,
        mfaPendingSecret: null,
        mfaRecoveryCodes: recoveryCodeHashes,
      },
    });
    return result.count === 1;
  }

  async disableMfa(id: string): Promise<void> {
    await prisma.user.update({
      where: { id },
      data: {
        mfaEnabled: false,
        mfaSecret: null,
        mfaPendingSecret: null,
        mfaRecoveryCodes: [],
      },
    });
  }

  /**
   * Removes one recovery-code digest in a single conditional UPDATE. Returns
   * true only for the one request that actually removed it, so a code can be
   * used once even under concurrent requests (QA-10).
   */
  async consumeRecoveryCode(id: string, codeHash: string): Promise<boolean> {
    const changed = await prisma.$executeRaw`
      UPDATE "users"
      SET "mfaRecoveryCodes" = array_remove("mfaRecoveryCodes", ${codeHash}),
          "updatedAt" = now()
      WHERE id = ${id}::uuid AND ${codeHash} = ANY("mfaRecoveryCodes")`;
    return changed === 1;
  }

  async countRecoveryCodes(id: string): Promise<number> {
    const user = await prisma.user.findUnique({
      where: { id },
      select: { mfaRecoveryCodes: true },
    });
    return user?.mfaRecoveryCodes.length ?? 0;
  }

  async bumpTokenVersion(id: string): Promise<void> {
    await prisma.user.update({
      where: { id },
      data: { tokenVersion: { increment: 1 } },
    });
  }

  // ---- Refresh tokens -----------------------------------------------------

  async createRefreshToken(
    data: NewRefreshToken,
    tx: Tx | typeof prisma = prisma,
  ): Promise<RefreshToken> {
    return tx.refreshToken.create({ data });
  }

  async findRefreshTokenByHash(
    tokenHash: string,
  ): Promise<(RefreshToken & { user: User }) | null> {
    return prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
  }

  /**
   * Revokes the token only if it is still active. Returns false if another
   * request revoked it first (concurrent reuse).
   */
  async revokeIfActive(
    id: string,
    replacedById: string | null,
    tx: Tx | typeof prisma = prisma,
  ): Promise<boolean> {
    const result = await tx.refreshToken.updateMany({
      where: { id, revokedAt: null },
      data: { revokedAt: new Date(), replacedById },
    });
    return result.count === 1;
  }

  async revokeFamily(familyId: string): Promise<number> {
    const result = await prisma.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return result.count;
  }

  async revokeAllForUser(userId: string): Promise<number> {
    const result = await prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return result.count;
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  }
}

export const authRepository = new AuthRepository();
