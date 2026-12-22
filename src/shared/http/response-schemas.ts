/**
 * Building blocks for route response schemas (Phase 5).
 *
 * Every route declares what it returns. The Zod serializer parses the reply
 * against that schema and drops any key that is not declared, so adding a
 * column or an `include` can never leak a field by accident. A reply that
 * does not fit its schema fails loudly (500) instead of going out unchecked.
 */
import { z, type ZodTypeAny } from "zod";

function isDecimalLike(v: unknown): v is { toFixed(dp: number): string } {
  return (
    v !== null &&
    typeof v === "object" &&
    typeof (v as { toFixed?: unknown }).toFixed === "function" &&
    // Prisma.Decimal (decimal.js) instances; numbers are handled separately.
    typeof (v as { isFinite?: unknown }).isFinite === "function"
  );
}

/**
 * Response fields are written with Zod 4 codecs: the serializer *encodes*
 * what a handler returns (the codec's output side) into JSON (its input
 * side). One-way transforms cannot be encoded, so every conversion here is a
 * codec. The JSON side is what the API document shows.
 */

const decimalLike = z.custom<{ toFixed(dp: number): string }>(isDecimalLike);

/** A timestamp: a `Date` or an ISO string from the handler, an ISO string out. */
export const dateTime = z.codec(z.string(), z.union([z.date(), z.string()]), {
  decode: (s) => s,
  encode: (v) => (v instanceof Date ? v.toISOString() : v),
});

/** A calendar date (a `@db.Date` column): `YYYY-MM-DD` out, no time or zone. */
export const calendarDate = z.codec(
  z.string(),
  z.union([z.date(), z.string()]),
  {
    decode: (s) => s,
    encode: (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v),
  },
);

/** Money and other fixed-point values: always a string with 2 decimals. */
export const decimalString = z.codec(
  z.string(),
  z.union([decimalLike, z.number(), z.string()]),
  {
    decode: (s) => s,
    encode: (v) => (typeof v === "string" ? v : v.toFixed(2)),
  },
);

export const paginationMeta = z.object({
  page: z.number().int(),
  limit: z.number().int(),
  total: z.number().int(),
  totalPages: z.number().int(),
});

/** The success envelope every JSON endpoint uses. */
export function success<T extends ZodTypeAny>(data: T) {
  return z.object({
    success: z.literal(true),
    message: z.string().optional(),
    data,
    correlationId: z.string().optional(),
  });
}

/** The success envelope for paginated lists (`data` is the page, `meta` the paging). */
export function paginated<T extends ZodTypeAny>(item: T) {
  return z.object({
    success: z.literal(true),
    message: z.string().optional(),
    data: z.array(item),
    meta: paginationMeta,
    correlationId: z.string().optional(),
  });
}

/** For 204 replies: documents the status; there is no body to serialize. */
export const noContent = z.null().describe("No Content");
