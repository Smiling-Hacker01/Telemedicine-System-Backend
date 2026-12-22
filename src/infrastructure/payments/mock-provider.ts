/**
 * The provider of development and tests: takes no money and needs no network.
 * Its webhooks are signed like a real provider's (webhook-signature.ts), and
 * a refund stays pending until `refund.processed` arrives (the sandbox
 * endpoint sends it).
 */
import { env } from "../../config/environment.js";
import { webhookDataSchemas, webhookEnvelopeSchema } from "./mock-events.js";
import type {
  CheckoutOrder,
  CreateOrderInput,
  PaymentProvider,
  ProviderEvent,
  RefundInput,
  RefundOutcome,
  SignatureResult,
  WebhookHeaders,
} from "./payment-provider.js";
import {
  SIGNATURE_HEADER,
  verifyWebhookSignature,
} from "./webhook-signature.js";

const compact = (uuid: string) => uuid.replace(/-/g, "");

export class MockPaymentProvider implements PaymentProvider {
  readonly name = "mock" as const;

  async createOrder(input: CreateOrderInput): Promise<CheckoutOrder> {
    return this.checkout(`mock_order_${compact(input.paymentId)}`, input);
  }

  checkout(
    orderId: string,
    input: Pick<CreateOrderInput, "amountMinor" | "currency">,
  ): CheckoutOrder {
    return {
      provider: this.name,
      orderId,
      keyId: null,
      amountMinor: input.amountMinor,
      currency: input.currency,
    };
  }

  verifyWebhook(raw: Buffer, headers: WebhookHeaders): SignatureResult {
    return verifyWebhookSignature({
      raw,
      header: headers[SIGNATURE_HEADER],
      secret: env.PAYMENT_WEBHOOK_SECRET,
      toleranceSec: env.PAYMENT_WEBHOOK_TOLERANCE_SEC,
    });
  }

  parseWebhook(body: unknown): ProviderEvent {
    const {
      eventId,
      event: name,
      data: raw,
    } = webhookEnvelopeSchema.parse(body);
    const base = (d: { paymentId?: string; consultationId: string }) => ({
      eventId,
      name,
      target: { paymentId: d.paymentId, consultationId: d.consultationId },
    });
    switch (name) {
      case "payment.succeeded": {
        const d = webhookDataSchemas[name].parse(raw);
        return {
          type: name,
          ...base(d),
          transactionId: d.transactionId,
          amount: d.amount.toFixed(2),
          currency: d.currency,
        };
      }
      case "payment.failed": {
        const d = webhookDataSchemas[name].parse(raw);
        return { type: name, ...base(d), failureReason: d.failureReason };
      }
      case "refund.processed":
      case "refund.failed": {
        const d = webhookDataSchemas[name].parse(raw);
        return {
          type: name,
          ...base(d),
          providerRefundId: d.transactionId,
          refundId: d.refundId,
          amount: d.amount.toFixed(2),
          currency: d.currency,
          failureReason: d.failureReason,
        };
      }
      case "dispute.updated": {
        const d = webhookDataSchemas[name].parse(raw);
        return {
          type: name,
          ...base(d),
          providerDisputeId: d.disputeId,
          status: d.status,
          amount: d.amount.toFixed(2),
          currency: d.currency,
          reason: d.reason,
          respondBy: d.respondBy ? new Date(d.respondBy) : undefined,
        };
      }
      default:
        // Acknowledged rather than rejected, so a provider adding events
        // never causes retries.
        return { type: "unhandled", eventId, name };
    }
  }

  async refund(input: RefundInput): Promise<RefundOutcome> {
    return {
      providerRefundId: `mock_rfnd_${compact(input.refundId)}`,
      status: "pending",
    };
  }

  async refundStatus(): Promise<RefundOutcome["status"]> {
    return "pending";
  }
}
