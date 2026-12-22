import type { Redis } from "ioredis";
import { getRedisClient } from "../../config/redis.js";

export interface WindowResult {
  allowed: boolean;
  /** Hits counted in the current window, this one included. */
  count: number;
  /** Seconds until the window resets (0 when unknown). */
  retryAfterSec: number;
}

/**
 * Counts one hit in a fixed window that starts with the first hit. One round
 * trip, and the key always gets an expiry, even if the process dies right
 * after. Redis errors propagate: a limit that can't be checked is not skipped.
 */
export async function hitWindow(
  key: string,
  limit: number,
  windowSec: number,
  redis: Redis = getRedisClient(),
): Promise<WindowResult> {
  const results = await redis
    .multi()
    .set(key, 0, "EX", windowSec, "NX")
    .incr(key)
    .ttl(key)
    .exec();
  const count = Number(results?.[1]?.[1] ?? Number.POSITIVE_INFINITY);
  const ttl = Number(results?.[2]?.[1] ?? 0);
  return {
    allowed: count <= limit,
    count,
    retryAfterSec: ttl > 0 ? ttl : 0,
  };
}
