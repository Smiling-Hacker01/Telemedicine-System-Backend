/**
 * Versioned search cache (QA-34).
 *
 * Every cached search result is stored under `search:v{n}:<hash of query>`.
 * Anything that can change a search result (a doctor created, updated or
 * verified; a slot created, booked, freed or cancelled) bumps `n` with one
 * `INCR`, so all earlier entries become unreachable at once and simply
 * expire. Redis being down never breaks search: reads and writes are
 * skipped (fail open) and the failure is logged.
 */
import crypto from "crypto";
import { getRedisClient } from "../../config/redis.js";
import { logger } from "../../config/logger.js";
import { canonicalJson } from "../../shared/utils/canonical-json.js";

export const SEARCH_VERSION_KEY = "search:version";

export function searchCacheKey(version: string, input: unknown): string {
  const hash = crypto
    .createHash("sha256")
    .update(canonicalJson(input))
    .digest("hex");
  return `search:v${version}:${hash}`;
}

/** The current cache generation, or null when Redis is unavailable. */
export async function currentSearchVersion(): Promise<string | null> {
  try {
    return (await getRedisClient().get(SEARCH_VERSION_KEY)) ?? "0";
  } catch (err) {
    logger.warn({ error: err }, "Search cache unavailable; searching uncached");
    return null;
  }
}

/**
 * Makes every cached search result stale. Called after the change has been
 * committed. Never throws: a failed bump is logged (results then age out by
 * their TTL).
 */
export async function invalidateSearchCache(reason: string): Promise<void> {
  try {
    await getRedisClient().incr(SEARCH_VERSION_KEY);
  } catch (err) {
    logger.warn(
      { error: err, reason },
      "Search cache invalidation failed; results may be stale until TTL",
    );
  }
}
