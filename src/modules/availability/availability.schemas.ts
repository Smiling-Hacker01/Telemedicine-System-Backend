import { z } from "zod";
import { SlotStatus } from "@prisma/client";
import { isoDate, isoDateTime, uuid } from "../../shared/validation/schemas.js";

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
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(1).max(24),
    slotDurationMinutes: z.number().int().min(15).max(120).default(30),
    bufferMinutes: z.number().int().min(0).max(60).default(5),
  })
  .refine((data) => data.endHour > data.startHour, {
    message: "endHour must be strictly after startHour",
    path: ["endHour"],
  });

export const querySlotsSchema = z
  .object({
    doctorId: uuid("doctorId").optional(),
    startDate: isoDateTime("startDate").optional(),
    endDate: isoDateTime("endDate").optional(),
    status: z.nativeEnum(SlotStatus).optional(),
  })
  .refine(
    (q) =>
      !q.startDate ||
      !q.endDate ||
      new Date(q.startDate) <= new Date(q.endDate),
    { message: "startDate must not be after endDate", path: ["endDate"] },
  );

export type CreateSlotInput = z.infer<typeof createSlotSchema>;
export type BulkCreateSlotsInput = z.infer<typeof bulkCreateSlotsSchema>;
export type QuerySlotsInput = z.infer<typeof querySlotsSchema>;
