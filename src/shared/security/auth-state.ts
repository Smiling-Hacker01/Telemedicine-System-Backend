import type { UserRole } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { getRedisClient } from "../../config/redis.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";

/**
 * The parts of a user that decide whether a token may still be used. Read on
 * every authenticated request, so it is cached briefly in Redis; every code
 * path that changes these fields must call `invalidateAuthState`.
 */
export interface AuthState {
  isActive: boolean;
  role: UserRole;
  tokenVersion: number;
  /** Gates booking (patients) and credential submission (doctors). */
  isEmailVerified: boolean;
}

/** Database access, kept on an object so tests can simulate failures. */
export const authStateLoader = {
  load(userId: string): Promise<AuthState | null> {
    return prisma.user.findUnique({
      where: { id: userId },
      select: {
        isActive: true,
        role: true,
        tokenVersion: true,
        isEmailVerified: true,
      },
    });
  },
};

const key = (userId: string) => `auth:state:${userId}`;

export async function getAuthState(userId: string): Promise<AuthState | null> {
  const ttl = env.AUTH_STATE_CACHE_TTL_SEC;
  if (ttl > 0) {
    try {
      const cached = await getRedisClient().get(key(userId));
      if (cached) {
        const state = JSON.parse(cached) as Partial<AuthState>;
        // An entry cached by an older release lacks newer fields: reload it.
        if (typeof state.isEmailVerified === "boolean") {
          return state as AuthState;
        }
      }
    } catch (err) {
      logger.warn({ err, userId }, "Auth state cache read failed; using DB");
    }
  }

  // Database errors propagate (500): they must never look like a bad token.
  const user = await authStateLoader.load(userId);
  if (!user) return null;

  if (ttl > 0) {
    try {
      await getRedisClient().set(key(userId), JSON.stringify(user), "EX", ttl);
    } catch (err) {
      logger.warn({ err, userId }, "Auth state cache write failed");
    }
  }
  return user;
}

export async function invalidateAuthState(userId: string): Promise<void> {
  try {
    await getRedisClient().del(key(userId));
  } catch (err) {
    // The entry expires within AUTH_STATE_CACHE_TTL_SEC anyway.
    logger.error({ err, userId }, "Auth state cache invalidation failed");
  }
}
