import { getRedisClient } from "../../config/redis.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { ServiceUnavailableError } from "../../shared/errors/app-error.js";
import { MFA_TICKET_LIFETIME_SEC } from "../../shared/security/tokens.js";

/**
 * Per-ticket state for MFA challenges, kept in Redis for the ticket's
 * lifetime:
 * - failed attempts: after MAX_FAILURES wrong codes the ticket is burned and
 *   the user has to log in with their password again;
 * - one-time use: a ticket that produced a session cannot produce another.
 *
 * If Redis is unavailable the guard fails closed (503): without it there is
 * no brute-force protection on 6-digit codes.
 */
export const MAX_MFA_FAILURES_PER_TICKET = 5;

const failKey = (ticketId: string) =>
  `${env.REDIS_KEY_PREFIX}mfa:ticket:${ticketId}:failures`;
const usedKey = (ticketId: string) =>
  `${env.REDIS_KEY_PREFIX}mfa:ticket:${ticketId}:used`;

async function withRedis<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    logger.error({ err }, "MFA ticket guard unavailable");
    throw new ServiceUnavailableError(
      "Multi-factor login is temporarily unavailable. Please try again shortly.",
    );
  }
}

/** True if the ticket was already used or has too many failed attempts. */
export async function isTicketBurned(ticketId: string): Promise<boolean> {
  return withRedis(async () => {
    const [failures, used] = await getRedisClient().mget(
      failKey(ticketId),
      usedKey(ticketId),
    );
    return (
      used !== null || Number(failures ?? 0) >= MAX_MFA_FAILURES_PER_TICKET
    );
  });
}

/** Records a wrong code; returns the number of failures so far. */
export async function recordTicketFailure(ticketId: string): Promise<number> {
  return withRedis(async () => {
    const results = await getRedisClient()
      .multi()
      .incr(failKey(ticketId))
      .expire(failKey(ticketId), MFA_TICKET_LIFETIME_SEC)
      .exec();
    return Number(results?.[0]?.[1] ?? MAX_MFA_FAILURES_PER_TICKET);
  });
}

/** Marks the ticket used. Returns false if another request already used it. */
export async function consumeTicket(ticketId: string): Promise<boolean> {
  return withRedis(async () => {
    const ok = await getRedisClient().set(
      usedKey(ticketId),
      "1",
      "EX",
      MFA_TICKET_LIFETIME_SEC,
      "NX",
    );
    return ok === "OK";
  });
}
