/**
 * Razorpay (Phase 12), over its REST API.
 *
 * Money moves only on what the webhook says. A webhook carries no timestamp,
 * so an old one could be sent again: that is harmless, because every event is
 * applied at most once and only as a valid step from the current state.
 */
import crypto from "crypto";
import { z } from "zod";
import { env } from "../../config/environment.js";
import { uuid } from "../../shared/validation/schemas.js";
import { providerId } from "./mock-events.js";
import {
  ProviderRejectedError,
  ProviderUnavailableError,
  type CheckoutOrder,
  type CreateOrderInput,
  type DisputeEventStatus,
  type PaymentProvider,
  type ProviderEvent,
  type RefundInput,
  type RefundOutcome,
  type SentRefund,
  type SignatureResult,
  type WebhookHeaders,
} from "./payment-provider.js";

export const RAZORPAY_SIGNATURE_HEADER = "x-razorpay-signature";
export const RAZORPAY_EVENT_ID_HEADER = "x-razorpay-event-id";
export const RAZORPAY_TIMEOUT_MS = 10_000;

export interface RazorpaySettings {
  apiUrl: string;
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  timeoutMs?: number;
}

const amount = z.number().int().nonnegative();
const currency = z.string().regex(/^[A-Z]{3}$/);

const paymentEntity = z.object({
  id: providerId("payment.id", 100),
  order_id: providerId("payment.order_id", 100).nullish(),
  amount,
  currency,
  error_description: z.string().nullish(),
});
/** Razorpay sends an empty `notes` as an array. */
const notes = z
  .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
  .nullish();
const refundEntity = z.object({
  id: providerId("refund.id", 100),
  payment_id: providerId("refund.payment_id", 100),
  amount,
  currency,
  notes,
});
const disputeEntity = z.object({
  id: providerId("dispute.id", 100),
  payment_id: providerId("dispute.payment_id", 100),
  amount,
  currency,
  reason_code: z.string().nullish(),
  reason_description: z.string().nullish(),
  /** Unix seconds. */
  respond_by: z.number().int().positive().nullish(),
});
const envelope = z.object({
  event: z.string().min(1).max(64),
  payload: z.record(z.string(), z.unknown()).default({}),
});

const DISPUTE_EVENTS: Record<string, DisputeEventStatus> = {
  "payment.dispute.created": "OPEN",
  "payment.dispute.action_required": "OPEN",
  "payment.dispute.under_review": "UNDER_REVIEW",
  "payment.dispute.won": "WON",
  "payment.dispute.lost": "LOST",
  "payment.dispute.closed": "CLOSED",
};

const major = (minor: number) => (minor / 100).toFixed(2);

const orderReply = z.object({ id: z.string().min(1).max(100) });
const refundReply = z.object({
  id: z.string().min(1).max(100),
  status: z.enum(["pending", "processed", "failed"]),
});

export class RazorpayProvider implements PaymentProvider {
  readonly name = "razorpay" as const;

  constructor(private readonly settings: RazorpaySettings) {}

  static fromEnv(): RazorpayProvider {
    const keyId = env.RAZORPAY_KEY_ID;
    const keySecret = env.RAZORPAY_KEY_SECRET;
    const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET;
    if (!keyId || !keySecret || !webhookSecret) {
      throw new Error("The RAZORPAY_* settings are not set");
    }
    return new RazorpayProvider({
      apiUrl: env.RAZORPAY_API_URL,
      keyId,
      keySecret,
      webhookSecret,
    });
  }

  async createOrder(input: CreateOrderInput): Promise<CheckoutOrder> {
    const order = await this.post("/orders", orderReply, {
      amount: input.amountMinor,
      currency: input.currency,
      receipt: input.paymentId,
      // Take the money as soon as the bank allows it.
      payment_capture: true,
      notes: {
        paymentId: input.paymentId,
        consultationId: input.consultationId,
      },
    });
    return this.checkout(order.id, input);
  }

  checkout(
    orderId: string,
    input: Pick<CreateOrderInput, "amountMinor" | "currency">,
  ): CheckoutOrder {
    return {
      provider: this.name,
      orderId,
      keyId: this.settings.keyId,
      amountMinor: input.amountMinor,
      currency: input.currency,
    };
  }

  async refund(input: RefundInput): Promise<RefundOutcome> {
    // A retry must repeat this body exactly, or Razorpay refuses the key.
    const refund = await this.post(
      `/payments/${encodeURIComponent(input.transactionId)}/refund`,
      refundReply,
      { amount: input.amountMinor, notes: { refundId: input.refundId } },
      { "X-Refund-Idempotency": input.refundId },
    );
    return { providerRefundId: refund.id, status: refund.status };
  }

  async refundStatus(sent: SentRefund): Promise<RefundOutcome["status"]> {
    const refund = await this.call(
      "GET",
      `/payments/${encodeURIComponent(sent.transactionId)}/refunds/${encodeURIComponent(sent.providerRefundId)}`,
      refundReply,
    );
    return refund.status;
  }

  verifyWebhook(raw: Buffer, headers: WebhookHeaders): SignatureResult {
    const header = headers[RAZORPAY_SIGNATURE_HEADER];
    if (header === undefined || header === "") {
      return { ok: false, reason: "missing" };
    }
    if (Array.isArray(header) || !/^[0-9a-f]{64}$/.test(header)) {
      return { ok: false, reason: "malformed" };
    }
    const expected = crypto
      .createHmac("sha256", this.settings.webhookSecret)
      .update(raw)
      .digest();
    return crypto.timingSafeEqual(expected, Buffer.from(header, "hex"))
      ? { ok: true }
      : { ok: false, reason: "mismatch" };
  }

  parseWebhook(
    body: unknown,
    raw: Buffer,
    headers: WebhookHeaders,
  ): ProviderEvent {
    const { event: name, payload } = envelope.parse(body);
    const sent = headers[RAZORPAY_EVENT_ID_HEADER];
    const eventId =
      typeof sent === "string" && /^[\x21-\x7E]{1,200}$/.test(sent)
        ? sent
        : `sha256_${crypto.createHash("sha256").update(raw).digest("hex")}`;
    const entity = <T>(kind: string, schema: z.ZodType<T>): T =>
      z.object({ entity: schema }).parse(payload[kind]).entity as T;

    if (name === "payment.captured" || name === "payment.failed") {
      const p = entity("payment", paymentEntity);
      const target = {
        orderId: p.order_id ?? undefined,
        transactionId: p.id,
      };
      if (name === "payment.failed") {
        return {
          type: name,
          eventId,
          name,
          target,
          failureReason: p.error_description?.slice(0, 500) || undefined,
        };
      }
      return {
        type: "payment.succeeded",
        eventId,
        name,
        target,
        transactionId: p.id,
        amount: major(p.amount),
        currency: p.currency,
      };
    }
    if (name === "refund.processed" || name === "refund.failed") {
      const r = entity("refund", refundEntity);
      const ours =
        r.notes && !Array.isArray(r.notes)
          ? uuid().safeParse(r.notes.refundId)
          : undefined;
      return {
        type: name,
        eventId,
        name,
        target: { transactionId: r.payment_id },
        providerRefundId: r.id,
        refundId: ours?.success ? ours.data : undefined,
        amount: major(r.amount),
        currency: r.currency,
      };
    }
    const disputeStatus = Object.hasOwn(DISPUTE_EVENTS, name)
      ? DISPUTE_EVENTS[name]
      : undefined;
    if (disputeStatus) {
      const d = entity("dispute", disputeEntity);
      return {
        type: "dispute.updated",
        eventId,
        name,
        target: { transactionId: d.payment_id },
        providerDisputeId: d.id,
        status: disputeStatus,
        amount: major(d.amount),
        currency: d.currency,
        reason: (d.reason_description || d.reason_code || "Not given").slice(
          0,
          500,
        ),
        respondBy: d.respond_by ? new Date(d.respond_by * 1000) : undefined,
      };
    }
    return { type: "unhandled", eventId, name };
  }

  private post<T>(
    path: string,
    reply: z.ZodType<T>,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    return this.call("POST", path, reply, JSON.stringify(body), {
      "content-type": "application/json",
      ...headers,
    });
  }

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    reply: z.ZodType<T>,
    body?: string,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const { apiUrl, keyId, keySecret, timeoutMs } = this.settings;
    let status: number;
    let json: unknown;
    try {
      const res = await fetch(`${apiUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          ...headers,
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs ?? RAZORPAY_TIMEOUT_MS),
      });
      status = res.status;
      json = await res.json().catch(() => undefined);
    } catch (err) {
      throw new ProviderUnavailableError("Razorpay could not be reached", {
        cause: err,
      });
    }
    if (status >= 200 && status < 300) {
      const parsed = reply.safeParse(json);
      if (parsed.success) return parsed.data;
      throw new ProviderUnavailableError("Razorpay sent an unexpected reply");
    }
    const error = z
      .object({ error: z.object({ description: z.string() }) })
      .safeParse(json);
    const why = `Razorpay answered ${status}${error.success ? `: ${error.data.error.description.slice(0, 300)}` : ""}`;
    // 409: the same refund is still being worked on. 401: our keys are wrong,
    // which says nothing about this payment.
    if (status >= 500 || [401, 403, 408, 409, 429].includes(status)) {
      throw new ProviderUnavailableError(why);
    }
    throw new ProviderRejectedError(why);
  }
}
