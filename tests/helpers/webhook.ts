import { env } from "../../src/config/environment.js";
import { generateHmacSignature } from "../../src/shared/security/crypto.js";

export interface WebhookEventInput {
  event: "payment.succeeded" | "payment.failed" | "refund.processed" | string;
  eventId?: string;
  data: Record<string, unknown>;
}

/**
 * Builds a signed webhook request. Returns the exact raw body that was signed,
 * so tests send the same bytes the signature covers.
 */
export function signedWebhook(input: WebhookEventInput): {
  payload: string;
  headers: Record<string, string>;
} {
  const body = {
    eventId:
      input.eventId ??
      `evt_${Date.now()}_${Math.random().toString(16).slice(2)}`,
    ...input,
  };
  const payload = JSON.stringify(body);
  return {
    payload,
    headers: {
      "content-type": "application/json",
      "x-amrutam-signature": generateHmacSignature(
        payload,
        env.PAYMENT_WEBHOOK_SECRET,
      ),
    },
  };
}
