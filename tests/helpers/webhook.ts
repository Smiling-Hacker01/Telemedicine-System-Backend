import { env } from "../../src/config/environment.js";
import {
  SIGNATURE_HEADER,
  signWebhookPayload,
} from "../../src/infrastructure/payments/webhook-signature.js";

export interface WebhookEventInput {
  event: "payment.succeeded" | "payment.failed" | "refund.processed" | string;
  eventId?: string;
  data: Record<string, unknown>;
}

/** Signature header for an exact raw body (`t=…,v1=…`). */
export function webhookSignature(
  raw: string,
  opts: { timestamp?: number; secret?: string } = {},
): string {
  return signWebhookPayload(
    raw,
    opts.secret ?? env.PAYMENT_WEBHOOK_SECRET,
    opts.timestamp,
  );
}

/**
 * Builds a signed webhook request. Returns the exact raw body that was signed,
 * so tests send the same bytes the signature covers.
 */
export function signedWebhook(
  input: WebhookEventInput,
  opts: { timestamp?: number; secret?: string } = {},
): {
  payload: string;
  headers: Record<string, string>;
} {
  const body = {
    ...input,
    eventId:
      input.eventId ??
      `evt_${Date.now()}_${Math.random().toString(16).slice(2)}`,
  };
  const payload = JSON.stringify(body);
  return {
    payload,
    headers: {
      "content-type": "application/json",
      [SIGNATURE_HEADER]: webhookSignature(payload, opts),
    },
  };
}
