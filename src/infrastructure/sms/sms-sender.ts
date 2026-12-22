/**
 * Outgoing SMS. Only a development adapter exists until a provider account
 * (MSG91 or Twilio) is set up; it writes to a Redis outbox that developers
 * and tests read. Every sender normalises the number to E.164 and enforces
 * a per-number hourly limit, so no adapter can be used to flood a phone.
 */
import crypto from "crypto";
import type { Redis } from "ioredis";
import { env } from "../../config/environment.js";
import { getRedisClient } from "../../config/redis.js";
import {
  TooManyRequestsError,
  ValidationError,
} from "../../shared/errors/app-error.js";

export interface OutgoingSms {
  to: string;
  body: string;
}

export interface SmsSender {
  send(message: OutgoingSms): Promise<{ id: string }>;
}

/** Longest body accepted: 10 concatenated GSM-7 segments. */
export const SMS_MAX_LENGTH = 1530;
export const SMS_OUTBOX_KEY = "sms:outbox";
const OUTBOX_MAX = 1000;

/**
 * E.164 (`+` and 7–15 digits). Spaces, dashes, dots and brackets are
 * removed; a 10-digit Indian mobile number gains `+91`. Anything else is
 * rejected rather than guessed.
 */
export function normalizePhone(raw: string): string {
  const compact = raw.trim().replace(/[\s().-]/g, "");
  const candidate = /^[6-9]\d{9}$/.test(compact) ? `+91${compact}` : compact;
  if (!/^\+[1-9]\d{6,14}$/.test(candidate)) {
    throw new ValidationError(
      "Phone number must be in E.164 format, e.g. +919876543210",
    );
  }
  return candidate;
}

/** Counts a message against the number's hourly allowance; throws 429 past it. */
export async function consumeSmsAllowance(
  phone: string,
  redis: Redis = getRedisClient(),
  limit = env.SMS_RATE_LIMIT_PER_HOUR,
): Promise<void> {
  // Keyed by a hash: the phone number itself never appears in Redis keys.
  const key = `sms:rate:${crypto.createHash("sha256").update(phone).digest("hex")}`;
  // One round trip: the window starts with the first message and always
  // has an expiry, even if this process dies right after.
  const results = await redis
    .multi()
    .set(key, 0, "EX", 3600, "NX")
    .incr(key)
    .exec();
  const count = Number(results?.[1]?.[1] ?? Number.POSITIVE_INFINITY);
  if (count > limit) {
    throw new TooManyRequestsError(
      "Too many messages to this number. Please try again later.",
    );
  }
}

function checkBody(body: string): void {
  if (body.length === 0 || body.length > SMS_MAX_LENGTH) {
    throw new ValidationError(
      `SMS body must be 1–${SMS_MAX_LENGTH} characters`,
    );
  }
}

/** Development adapter: appends to the `sms:outbox` Redis list. */
export class DevSmsSender implements SmsSender {
  constructor(private readonly redis: Redis = getRedisClient()) {}

  async send(message: OutgoingSms): Promise<{ id: string }> {
    const to = normalizePhone(message.to);
    checkBody(message.body);
    await consumeSmsAllowance(to, this.redis);
    const id = crypto.randomUUID();
    await this.redis
      .multi()
      .lpush(
        SMS_OUTBOX_KEY,
        JSON.stringify({
          id,
          to,
          body: message.body,
          sentAt: new Date().toISOString(),
        }),
      )
      .ltrim(SMS_OUTBOX_KEY, 0, OUTBOX_MAX - 1)
      .exec();
    return { id };
  }
}

export function createSmsSender(): SmsSender {
  switch (env.SMS_PROVIDER) {
    case "dev":
      return new DevSmsSender();
  }
}
