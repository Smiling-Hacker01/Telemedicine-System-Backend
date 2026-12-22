/**
 * What the application needs from a payment provider (Phase 12). Each adapter
 * translates its provider's requests and webhooks to and from these types;
 * the payment rules never see a provider's own format.
 */
export type PaymentProviderName = "mock" | "razorpay";

/** What a web or mobile checkout needs to take the payment. */
export interface CheckoutOrder {
  provider: PaymentProviderName;
  orderId: string;
  /** The provider's public key id; null for the mock. */
  keyId: string | null;
  /** In the currency's smallest unit (paise). */
  amountMinor: number;
  currency: string;
}

export interface CreateOrderInput {
  paymentId: string;
  consultationId: string;
  amountMinor: number;
  currency: string;
}

export interface RefundInput {
  /** Ours; also the idempotency key, so a retry can't refund twice. */
  refundId: string;
  /** The provider's id of the payment to refund. */
  transactionId: string;
  amountMinor: number;
  currency: string;
}

/** A refund the provider has already accepted. */
export interface SentRefund {
  providerRefundId: string;
  transactionId: string;
}

export interface RefundOutcome {
  providerRefundId: string;
  status: "pending" | "processed" | "failed";
}

export type DisputeEventStatus =
  "OPEN" | "UNDER_REVIEW" | "WON" | "LOST" | "CLOSED";

/** How a provider event points at one of our payments. */
export interface EventTarget {
  paymentId?: string;
  consultationId?: string;
  /** The provider's order (Payment.providerReference). */
  orderId?: string;
  /** The provider's payment (Payment.transactionId). */
  transactionId?: string;
}

interface EventBase {
  eventId: string;
  /** The provider's own name for the event, for the record. */
  name: string;
  target: EventTarget;
}

/** Amounts are decimal strings in the major unit ("500.00"). */
export type ProviderEvent =
  | (EventBase & {
      type: "payment.succeeded";
      transactionId: string;
      amount: string;
      currency: string;
    })
  | (EventBase & { type: "payment.failed"; failureReason?: string })
  | (EventBase & {
      type: "refund.processed" | "refund.failed";
      providerRefundId: string;
      /** Our refund id, when the provider sent it back. */
      refundId?: string;
      amount: string;
      currency: string;
      failureReason?: string;
    })
  | (EventBase & {
      type: "dispute.updated";
      providerDisputeId: string;
      status: DisputeEventStatus;
      amount: string;
      currency: string;
      reason: string;
      respondBy?: Date;
    })
  /** Authentic, but nothing we act on. */
  | { type: "unhandled"; eventId: string; name: string };

export type WebhookHeaders = Record<string, string | string[] | undefined>;

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: "missing" | "malformed" | "stale" | "mismatch" };

export interface PaymentProvider {
  readonly name: PaymentProviderName;
  createOrder(input: CreateOrderInput): Promise<CheckoutOrder>;
  /** What the checkout needs for an order made earlier. */
  checkout(
    orderId: string,
    input: Pick<CreateOrderInput, "amountMinor" | "currency">,
  ): CheckoutOrder;
  /** Over the exact bytes received. */
  verifyWebhook(raw: Buffer, headers: WebhookHeaders): SignatureResult;
  /** Reads a verified webhook. Throws a ZodError if it is not well formed. */
  parseWebhook(
    body: unknown,
    raw: Buffer,
    headers: WebhookHeaders,
  ): ProviderEvent;
  refund(input: RefundInput): Promise<RefundOutcome>;
  /** For a refund whose webhook never arrived. */
  refundStatus(sent: SentRefund): Promise<RefundOutcome["status"]>;
}

/** The provider refused for good: asking again would give the same answer. */
export class ProviderRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderRejectedError";
  }
}

/** The provider can't be reached or is having trouble: try again later. */
export class ProviderUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderUnavailableError";
  }
}
