import { Prisma } from "@prisma/client";
import { logger } from "../../config/logger.js";

/**
 * Postgres SQLSTATEs that mean "this transaction lost a race; running it again
 * may succeed": serialization_failure and deadlock_detected.
 */
const RETRYABLE_SQLSTATES = new Set(["40001", "40P01"]);

/**
 * Prisma codes for "the database could not serve this in time": P2024 (no
 * pool connection within the pool timeout) and P2028 (the interactive
 * transaction could not start within maxWait, or hit its timeout and was
 * rolled back). Nothing was committed, so the work can be retried; if it
 * keeps happening the service is overloaded and answers 503.
 */
const TRANSIENT_CODES = new Set(["P2024", "P2028"]);

/** True for an overload or timeout error (see TRANSIENT_CODES). */
export function isTransientDatabaseError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    TRANSIENT_CODES.has(err.code)
  );
}

/**
 * Explicit limits for interactive transactions: wait up to 5 s for a
 * connection, run for at most 10 s. (Prisma defaults are 2 s and 5 s, which
 * a loaded host can exceed for a healthy request.)
 */
export const TX_LIMITS = { maxWait: 5_000, timeout: 10_000 } as const;

/**
 * Classifies by error *code* (QA-26), never by message text:
 * - P2034: Prisma's "transaction failed due to a write conflict or deadlock";
 * - P2024 / P2028: transient overload or timeout (see TRANSIENT_CODES);
 * - P2010: a raw query failed; retryable when its SQLSTATE is 40001/40P01.
 */
export function isRetryableTransactionError(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === "P2034") return true;
  if (TRANSIENT_CODES.has(err.code)) return true;
  if (err.code === "P2010") {
    const sqlState = (err.meta as { code?: unknown } | undefined)?.code;
    return typeof sqlState === "string" && RETRYABLE_SQLSTATES.has(sqlState);
  }
  return false;
}

/** True for a unique-constraint violation, optionally on a given column. */
export function isUniqueViolation(err: unknown, field?: string): boolean {
  if (
    !(err instanceof Prisma.PrismaClientKnownRequestError) ||
    err.code !== "P2002"
  ) {
    return false;
  }
  if (!field) return true;
  const target = err.meta?.target;
  const fields = Array.isArray(target) ? target : [String(target ?? "")];
  return fields.some((t) => String(t).includes(field));
}

export interface RetryOptions {
  /** Attempts in total, including the first. */
  attempts?: number;
  /** Extra errors worth retrying (e.g. a random-reference collision). */
  retryIf?: (err: unknown) => boolean;
  /** Called when attempts run out; its return value is thrown. */
  onExhausted?: (err: unknown) => unknown;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` (normally a whole `prisma.$transaction`) and retries it on
 * retryable failures with jittered backoff. Non-retryable errors propagate
 * immediately.
 */
export async function withTransactionRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const sleep = opts.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const retryable =
        isRetryableTransactionError(err) || (opts.retryIf?.(err) ?? false);
      if (!retryable) throw err;
      if (attempt >= attempts) {
        logger.warn({ err, attempt }, "Transaction retries exhausted");
        throw opts.onExhausted ? opts.onExhausted(err) : err;
      }
      // 25-75 ms, 50-150 ms, ... so racing retries spread out.
      const base = 50 * attempt;
      await sleep(base / 2 + Math.random() * base);
    }
  }
}
