import { z } from "zod";
import { money, uuid } from "../../shared/validation/schemas.js";

export const initiatePaymentSchema = z.object({
  consultationId: uuid("consultationId"),
});

/** Visible ASCII, as providers use for event and transaction ids. */
const providerId = (label: string, max: number) =>
  z
    .string()
    .min(1, `${label} is required`)
    .max(max)
    .regex(/^[\x21-\x7E]+$/, `${label} must be visible ASCII`);

const currency = z
  .string()
  .regex(/^[A-Z]{3}$/, "currency must be an ISO 4217 code such as INR");

/**
 * Every event has these. Unknown event types are acknowledged
 * (`EVENT_UNHANDLED`) rather than rejected, so a provider adding events never
 * causes retries.
 */
export const webhookEnvelopeSchema = z.object({
  event: z.string().min(1).max(64),
  eventId: providerId("eventId", 255),
  data: z.record(z.string(), z.unknown()),
});

const target = {
  consultationId: uuid("consultationId"),
  paymentId: uuid("paymentId").optional(),
};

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
  "refund.processed": z.object({
    ...target,
    /** The provider's id for the refund itself. */
    transactionId: providerId("transactionId", 100),
    amount: money(),
    currency,
  }),
} as const;

export const sandboxCompleteSchema = z.object({
  outcome: z.enum(["success", "failure", "refund"]),
  failureReason: z.string().trim().min(1).max(500).optional(),
});

export type InitiatePaymentInput = z.infer<typeof initiatePaymentSchema>;
export type SandboxCompleteInput = z.infer<typeof sandboxCompleteSchema>;
export type WebhookData<E extends keyof typeof webhookDataSchemas> = z.infer<
  (typeof webhookDataSchemas)[E]
>;
