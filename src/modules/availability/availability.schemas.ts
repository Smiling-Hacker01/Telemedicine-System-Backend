import { z } from "zod";
import { SlotStatus } from "@prisma/client";
import {
  isoDate,
  isoDateOrDateTime,
  isDateOnly,
  isoDateTime,
  pagination,
  timeZone,
  uuid,
} from "../../shared/validation/schemas.js";

/** Longest date range a listing without a doctorId may span (QA-33). */
export const MAX_UNSCOPED_RANGE_DAYS = 31;

export const createSlotSchema = z
  .object({
    startTime: isoDateTime("startTime"),
    endTime: isoDateTime("endTime"),
  })
  .refine((data) => new Date(data.endTime) > new Date(data.startTime), {
    message: "endTime must be strictly after startTime",
    path: ["endTime"],
  });

export const bulkCreateSlotsSchema = z
  .object({
    date: isoDate("date"),
    /** Local wall-clock hours in `timezone` (QA-31). */
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(1).max(24),
    slotDurationMinutes: z.number().int().min(15).max(120).default(30),
    bufferMinutes: z.number().int().min(0).max(60).default(5),
    timezone: timeZone("timezone"),
  })
  .refine((data) => data.endHour > data.startHour, {
    message: "endHour must be strictly after startHour",
    path: ["endHour"],
  });

/**
 * Listing slots (QA-33). Either a doctor or a date range is required, so the
 * public endpoint can never be asked for "every slot there is". A date
 * (`YYYY-MM-DD`) is read in `tz`: `startDate` from the start of that day,
 * `endDate` to the end of it. The public defaults are open slots from now on.
 */
const slotQueryFields = z.object({
  doctorId: uuid("doctorId").optional(),
  startDate: isoDateOrDateTime("startDate").optional(),
  endDate: isoDateOrDateTime("endDate").optional(),
  status: z.nativeEnum(SlotStatus).default(SlotStatus.AVAILABLE),
  tz: timeZone("tz"),
  ...pagination(500, 100),
});

// Bounds of one kind compare exactly here (two dates share the zone); a date
// with a date-time is checked once the date is resolved in `tz`.
function checkDateOrder(
  q: { startDate?: string; endDate?: string },
  ctx: z.RefinementCtx,
) {
  if (
    q.startDate &&
    q.endDate &&
    isDateOnly(q.startDate) === isDateOnly(q.endDate) &&
    Date.parse(q.startDate) > Date.parse(q.endDate)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endDate"],
      message: "startDate must not be after endDate",
    });
  }
}

export const querySlotsSchema = slotQueryFields.superRefine((q, ctx) => {
  if (!q.doctorId && !(q.startDate && q.endDate)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["doctorId"],
      message: "Give a doctorId, or both startDate and endDate",
    });
  }
  checkDateOrder(q, ctx);
});

/**
 * A doctor's own slots (`GET /availability/mine`): the same filters without
 * a doctorId, and listed whatever the doctor's verification state, so a
 * doctor awaiting review can see the open times they have added.
 */
export const queryMySlotsSchema = slotQueryFields
  .omit({ doctorId: true })
  .superRefine(checkDateOrder);

export type CreateSlotInput = z.infer<typeof createSlotSchema>;
export type BulkCreateSlotsInput = z.infer<typeof bulkCreateSlotsSchema>;
export type QuerySlotsInput = z.infer<typeof querySlotsSchema>;
export type QueryMySlotsInput = z.infer<typeof queryMySlotsSchema>;
