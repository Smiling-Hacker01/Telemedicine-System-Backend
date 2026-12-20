import { z } from "zod";
import { ConsultationStatus, ConsultationType } from "@prisma/client";
import { pagination, text, uuid } from "../../shared/validation/schemas.js";

export const createBookingSchema = z.object({
  slotId: uuid("slotId"),
  consultationType: z
    .nativeEnum(ConsultationType)
    .default(ConsultationType.VIDEO),
  notes: text(1, 1000).optional(),
});

export const cancelBookingSchema = z.object({
  cancellationReason: z
    .string()
    .trim()
    .min(5, "Please provide a valid cancellation reason")
    .max(500),
});

export const queryBookingsSchema = z.object({
  ...pagination(50, 20),
  status: z.nativeEnum(ConsultationStatus).optional(),
});

export type CreateBookingInput = z.infer<typeof createBookingSchema>;
export type CancelBookingInput = z.infer<typeof cancelBookingSchema>;
export type QueryBookingsInput = z.infer<typeof queryBookingsSchema>;
