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

export const rescheduleBookingSchema = z.object({
  newSlotId: uuid("newSlotId"),
});

/** Every booking reference starts with this, for Divish Telemedicine. */
export const BOOKING_REFERENCE_PREFIX = "DVT";

/** `:reference` path parameter; letters may be typed in lower case. */
export const bookingReferenceParams = z.object({
  reference: z
    .string()
    .trim()
    .toUpperCase()
    .regex(
      new RegExp(`^${BOOKING_REFERENCE_PREFIX}-[A-Z0-9]{4,8}-[A-Z0-9]{6,12}$`),
      `reference must look like ${BOOKING_REFERENCE_PREFIX}-20260101-XXXXXXXX`,
    ),
});

export const queryBookingsSchema = z.object({
  ...pagination(50, 20),
  status: z.nativeEnum(ConsultationStatus).optional(),
});

export type CreateBookingInput = z.infer<typeof createBookingSchema>;
export type CancelBookingInput = z.infer<typeof cancelBookingSchema>;
export type RescheduleBookingInput = z.infer<typeof rescheduleBookingSchema>;
export type QueryBookingsInput = z.infer<typeof queryBookingsSchema>;
