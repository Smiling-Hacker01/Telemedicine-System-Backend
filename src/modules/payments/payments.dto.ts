import { z } from "zod";
import { ConsultationStatus, PaymentStatus } from "@prisma/client";
import { dateTime } from "../../shared/http/response-schemas.js";

/** A payment as the booking's parties see it; provider internals stay out. */
export const paymentViewSchema = z.object({
  paymentId: z.string(),
  consultationId: z.string(),
  status: z.nativeEnum(PaymentStatus),
  amount: z.string(),
  currency: z.string(),
  provider: z.string(),
  transactionId: z.string().nullable(),
  failureReason: z.string().nullable(),
  updatedAt: dateTime,
});

export const initiatedPaymentSchema = paymentViewSchema.extend({
  bookingReference: z.string(),
  payBy: dateTime,
  /** Present only while the mock provider's sandbox is enabled. */
  sandboxCompleteUrl: z.string().optional(),
});

export const consultationPaymentSchema = paymentViewSchema.extend({
  consultationStatus: z.nativeEnum(ConsultationStatus),
  payBy: dateTime.nullable(),
});

export const webhookAckSchema = z.object({
  received: z.literal(true),
  status: z.string(),
});
