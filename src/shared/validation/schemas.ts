import { z } from "zod";
import { env } from "../../config/environment.js";
import { isValidTimeZone } from "../utils/timezone.js";

/**
 * Shared Zod building blocks used by every route schema. Keeping them in one
 * place means a rule (for example "money has at most 2 decimals") is defined
 * once and enforced the same way on every endpoint.
 */

/** RFC 4122 UUID (any version, case-insensitive). */
export const uuid = (label = "id") =>
  z.string().uuid(`${label} must be a valid UUID`);

/** `:id` path parameter. */
export const idParams = z.object({ id: uuid("id") });

/** `:consultationId` path parameter. */
export const consultationIdParams = z.object({
  consultationId: uuid("consultationId"),
});

/**
 * Strict calendar date `YYYY-MM-DD`. Rejects impossible dates such as
 * 2026-02-31 or 2026-13-01 instead of letting JavaScript roll them over.
 */
export const isoDate = (label = "date") =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} must be in YYYY-MM-DD format`)
    .refine(isRealCalendarDate, `${label} is not a valid calendar date`);

export function isRealCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

/** ISO-8601 date-time with an explicit `Z` or numeric offset. */
export const isoDateTime = (label = "datetime") =>
  z.string().datetime({
    offset: true,
    message: `${label} must be an ISO-8601 date-time`,
  });

/** Trimmed, bounded text. Whitespace-only input fails the `min` check. */
export const text = (min: number, max: number) =>
  z.string().trim().min(min).max(max);

/** Email: trimmed and lower-cased before validation. */
export const email = z
  .string()
  .trim()
  .toLowerCase()
  .email("Invalid email address")
  .max(255);

/** bcrypt only uses the first 72 bytes of a password, so longer input is rejected. */
export const BCRYPT_MAX_BYTES = 72;

export const newPassword = z
  .string()
  .min(8, "Password must be at least 8 characters long")
  .refine(
    (p) => Buffer.byteLength(p, "utf8") <= BCRYPT_MAX_BYTES,
    `Password must be at most ${BCRYPT_MAX_BYTES} bytes`,
  )
  .refine(
    (p) => /[A-Z]/.test(p),
    "Password must contain at least one uppercase letter",
  )
  .refine(
    (p) => /[a-z]/.test(p),
    "Password must contain at least one lowercase letter",
  )
  .refine((p) => /[0-9]/.test(p), "Password must contain at least one digit")
  .refine(
    (p) => /[^A-Za-z0-9]/.test(p),
    "Password must contain at least one special character",
  );

/** Password presented at login: bounded to stop huge payloads reaching bcrypt. */
export const existingPassword = z
  .string()
  .min(1, "Password is required")
  .max(1024);

/** E.164 phone number, e.g. +919876543210 (fits the VarChar(20) column). */
export const phone = z
  .string()
  .trim()
  .regex(
    /^\+[1-9]\d{6,14}$/,
    "Phone must be in E.164 format, e.g. +919876543210",
  );

/** Largest value a Postgres Decimal(10, 2) column can hold. */
export const MONEY_MAX = 99_999_999.99;

/** Positive amount with at most 2 decimal places that fits Decimal(10, 2). */
export const money = (label = "amount") =>
  z
    .number()
    .positive(`${label} must be greater than zero`)
    .max(MONEY_MAX, `${label} must be at most ${MONEY_MAX}`)
    .refine(
      hasAtMostTwoDecimals,
      `${label} must have at most 2 decimal places`,
    );

export function hasAtMostTwoDecimals(value: number): boolean {
  const cents = value * 100;
  return Math.abs(cents - Math.round(cents)) < 1e-6;
}

/** Standard pagination query (`limit` max is per-endpoint). */
export const pagination = (maxLimit = 50, defaultLimit = 20) => ({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(maxLimit).default(defaultLimit),
});

/**
 * An IANA time zone (`Asia/Kolkata`, `America/New_York`, `UTC`), defaulting
 * to DEFAULT_TIMEZONE. Local dates and hours are interpreted in it.
 */
export const timeZone = (label = "timezone") =>
  z
    .string()
    .max(64)
    .default(env.DEFAULT_TIMEZONE)
    .refine(isValidTimeZone, `${label} must be an IANA time zone`);

/** Either a calendar date (`YYYY-MM-DD`) or an ISO-8601 date-time with offset. */
export const isoDateOrDateTime = (label = "date") =>
  z.union([isoDate(label), isoDateTime(label)], {
    errorMap: () => ({
      message: `${label} must be YYYY-MM-DD or an ISO-8601 date-time`,
    }),
  });

/** True when the value is a date without a time part. */
export const isDateOnly = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
