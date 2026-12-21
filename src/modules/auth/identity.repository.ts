import { Prisma, UserTokenPurpose, type UserToken } from "@prisma/client";
import { prisma } from "../../config/database.js";

type Tx = Prisma.TransactionClient;

/** The user fields the identity flows need alongside a token. */
const tokenUserSelect = {
  id: true,
  email: true,
  role: true,
  isActive: true,
  isEmailVerified: true,
  passwordHash: true,
  tokenVersion: true,
  lockedUntil: true,
  profile: { select: { firstName: true } },
} satisfies Prisma.UserSelect;

export type TokenUser = Prisma.UserGetPayload<{
  select: typeof tokenUserSelect;
}>;
export type UserTokenWithUser = UserToken & { user: TokenUser };

export class IdentityRepository {
  /**
   * Stores a new token digest and deletes the user's unused tokens for the
   * same purpose, so only the most recent link works.
   */
  async issueToken(data: {
    userId: string;
    purpose: UserTokenPurpose;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<UserToken> {
    return prisma.$transaction(async (tx) => {
      await tx.userToken.deleteMany({
        where: { userId: data.userId, purpose: data.purpose, usedAt: null },
      });
      return tx.userToken.create({ data });
    });
  }

  async findToken(tokenHash: string): Promise<UserTokenWithUser | null> {
    return prisma.userToken.findUnique({
      where: { tokenHash },
      include: { user: { select: tokenUserSelect } },
    });
  }

  async findUserById(id: string): Promise<TokenUser | null> {
    return prisma.user.findUnique({ where: { id }, select: tokenUserSelect });
  }

  async findUserByEmail(email: string): Promise<TokenUser | null> {
    return prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      select: tokenUserSelect,
    });
  }

  /**
   * Marks the token used if it is still unused and unexpired. Of two
   * concurrent requests with the same token only one gets true.
   */
  async consumeToken(id: string, tx: Tx): Promise<boolean> {
    const now = new Date();
    const result = await tx.userToken.updateMany({
      where: { id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    return result.count === 1;
  }

  async markEmailVerified(userId: string, tx: Tx | typeof prisma = prisma) {
    await tx.user.update({
      where: { id: userId },
      data: { isEmailVerified: true },
    });
  }

  /** The newest password hashes, the current one first. */
  async recentPasswordHashes(userId: string, depth: number): Promise<string[]> {
    const rows = await prisma.passwordHistory.findMany({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: depth,
      select: { passwordHash: true },
    });
    return rows.map((r) => r.passwordHash);
  }

  /**
   * Sets a new password and ends every session: bumps tokenVersion (access
   * tokens), revokes all refresh tokens, clears any lockout, records the
   * hash in the history and keeps only the newest `historyDepth` entries.
   * Returns the new tokenVersion.
   */
  async setPassword(
    userId: string,
    passwordHash: string,
    historyDepth: number,
    tx: Tx,
  ): Promise<number> {
    const user = await tx.user.update({
      where: { id: userId },
      data: {
        passwordHash,
        tokenVersion: { increment: 1 },
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
      select: { tokenVersion: true },
    });
    await tx.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.passwordHistory.create({ data: { userId, passwordHash } });
    const keep = await tx.passwordHistory.findMany({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: historyDepth,
      select: { id: true },
    });
    await tx.passwordHistory.deleteMany({
      where: { userId, id: { notIn: keep.map((k) => k.id) } },
    });
    return user.tokenVersion;
  }

  async deleteUnusedTokens(
    userId: string,
    purpose: UserTokenPurpose,
    tx: Tx,
  ): Promise<void> {
    await tx.userToken.deleteMany({ where: { userId, purpose, usedAt: null } });
  }

  /** Deletes tokens that expired, or were used, before `before`. */
  async deleteStaleTokens(before: Date): Promise<number> {
    const result = await prisma.userToken.deleteMany({
      where: {
        OR: [{ expiresAt: { lt: before } }, { usedAt: { lt: before } }],
      },
    });
    return result.count;
  }

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  }
}

export const identityRepository = new IdentityRepository();
