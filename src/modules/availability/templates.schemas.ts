import { z } from "zod";
import { Weekday } from "@prisma/client";
import { env } from "../../config/environment.js";
import { isValidTimeZone } from "../../shared/utils/timezone.js";
import { isoDate } from "../../shared/validation/schemas.js";

const startTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "startTime must be HH:MM (00:00-23:59)");
/** 24:00 is the end of the day. */
const endTime = z
  .string()
  .regex(
    /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/,
    "endTime must be HH:MM (up to 24:00)",
  );

const fields = {
  weekday: z.nativeEnum(Weekday),
  /** Local wall-clock times in `timezone`. */
  startTime,
  endTime,
  slotDurationMinutes: z.number().int().min(15).max(240),
  bufferMinutes: z.number().int().min(0).max(60),
  timezone: z
    .string()
    .max(64)
    .refine(isValidTimeZone, "timezone must be an IANA time zone"),
  effectiveFrom: isoDate("effectiveFrom"),
  /** Last day it applies to; null for no end. */
  effectiveTo: isoDate("effectiveTo").nullable(),
};

// Rules across fields (end after start, at least one slot fits, the date
// range) are checked by the service, on the stored values merged with a patch.
export const createTemplateSchema = z.object({
  ...fields,
  slotDurationMinutes: fields.slotDurationMinutes.default(30),
  bufferMinutes: fields.bufferMinutes.default(5),
  timezone: fields.timezone.default(env.DEFAULT_TIMEZONE),
  /** Defaults to today in `timezone`. */
  effectiveFrom: fields.effectiveFrom.optional(),
  effectiveTo: fields.effectiveTo.default(null),
});

export const updateTemplateSchema = z
  .object(fields)
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "At least one field must be provided",
  });

export type CreateTemplateInput = z.infer<typeof createTemplateSchema>;
export type UpdateTemplateInput = z.infer<typeof updateTemplateSchema>;
