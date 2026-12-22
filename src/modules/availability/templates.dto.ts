import { z } from "zod";
import { Weekday, type ScheduleTemplate } from "@prisma/client";
import { calendarDate, dateTime } from "../../shared/http/response-schemas.js";
import { formatMinutes } from "./slot-windows.js";

export const scheduleTemplateSchema = z.object({
  id: z.string(),
  weekday: z.nativeEnum(Weekday),
  startTime: z.string(),
  endTime: z.string(),
  slotDurationMinutes: z.number().int(),
  bufferMinutes: z.number().int(),
  timezone: z.string(),
  effectiveFrom: calendarDate,
  effectiveTo: calendarDate.nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

/** What applying a template did to the doctor's open slots. */
export const templateSyncSchema = z.object({
  created: z.number().int(),
  reactivated: z.number().int(),
  /** Already there from an earlier run. */
  kept: z.number().int(),
  /** Overlaps another slot, or a slot the doctor cancelled. */
  skipped: z.number().int(),
  /** Open slots that no longer fit the template and were closed. */
  withdrawn: z.number().int(),
});

export type TemplateSync = z.output<typeof templateSyncSchema>;

export function toScheduleTemplate(
  t: ScheduleTemplate,
): z.output<typeof scheduleTemplateSchema> {
  return {
    id: t.id,
    weekday: t.weekday,
    startTime: formatMinutes(t.startMinute),
    endTime: formatMinutes(t.endMinute),
    slotDurationMinutes: t.slotDurationMinutes,
    bufferMinutes: t.bufferMinutes,
    timezone: t.timezone,
    effectiveFrom: t.effectiveFrom,
    effectiveTo: t.effectiveTo,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}
