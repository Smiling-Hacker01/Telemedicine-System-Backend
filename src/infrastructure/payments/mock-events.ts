/** The mock provider's webhook format, validated (QA-05). */
import { z } from "zod";
import { DisputeStatus } from "@prisma/client";
import { isoDateTime, money, uuid } from "../../shared/validation/schemas.js";

/** Visible ASCII, as providers use for event and transaction ids. */
export const providerId = (label: string, max: number) =>
  z
    .string()
    .min(1, `${label} is required`)
    .max(max)
    .regex(/^[\x21-\x7E]+$/, `${label} must be visible ASCII`);

const currency = z
  .string()
  .regex(/^[A-Z]{3}$/, "currency must be an ISO 4217 code such as INR");

export const webhookEnvelopeSchema = z.object({
  event: z.string().min(1).max(64),
  eventId: providerId("eventId", 255),
  data: z.record(z.string(), z.unknown()),
});

const target = {
  consultationId: uuid("consultationId"),
  paymentId: uuid("paymentId").optional(),
};

const refund = z.object({
  ...target,
  /** The provider's id for the refund itself. */
  transactionId: providerId("transactionId", 100),
  /** Our id, sent back. */
  refundId: uuid("refundId").optional(),
  amount: money(),
  currency,
  failureReason: z.string().trim().max(500).optional(),
});

export const webhookDataSchemas = {
  "payment.succeeded": z.object({
    ...target,
    transactionId: providerId("transactionId", 100),
    amount: money(),
    currency,
  }),
  "payment.failed": z.object({
    ...target,
    transactionId: providerId("transactionId", 100).optional(),
    amount: money().optional(),
    currency: currency.optional(),
    failureReason: z.string().trim().max(500).optional(),
  }),
  "refund.processed": refund,
  "refund.failed": refund,
  "dispute.updated": z.object({
    ...target,
    disputeId: providerId("disputeId", 100),
    status: z.nativeEnum(DisputeStatus),
    amount: money(),
    currency,
    reason: z.string().trim().min(1).max(500),
    respondBy: isoDateTime("respondBy").optional(),
  }),
} as const;
