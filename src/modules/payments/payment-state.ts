import { ConsultationStatus, PaymentStatus } from "@prisma/client";

/**
 * Payment lifecycle (QA-21), as a pure module:
 *
 *   INITIATED -> PENDING            (patient starts checkout)
 *   INITIATED | PENDING -> SUCCESS | FAILED   (provider webhook)
 *   FAILED -> PENDING | SUCCESS     (retry)
 *   SUCCESS -> REFUND_PENDING       (booking cancelled after payment)
 *   REFUND_PENDING -> REFUNDED      (provider confirms the refund)
 */
const P = PaymentStatus;

export const PAYMENT_TRANSITIONS: Readonly<
  Record<PaymentStatus, readonly PaymentStatus[]>
> = {
  [P.INITIATED]: [P.PENDING, P.SUCCESS, P.FAILED],
  [P.PENDING]: [P.SUCCESS, P.FAILED],
  [P.FAILED]: [P.PENDING, P.SUCCESS],
  [P.SUCCESS]: [P.REFUND_PENDING],
  [P.REFUND_PENDING]: [P.REFUNDED],
  [P.REFUNDED]: [],
};

export function canPaymentTransition(
  from: PaymentStatus,
  to: PaymentStatus,
): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}

export const KNOWN_EVENTS = [
  "payment.succeeded",
  "payment.failed",
  "refund.processed",
] as const;
export type KnownEvent = (typeof KNOWN_EVENTS)[number];

export function isKnownEvent(event: string): event is KnownEvent {
  return (KNOWN_EVENTS as readonly string[]).includes(event);
}

export type WebhookOutcome =
  | "PAYMENT_SUCCESS"
  | "PAYMENT_FAILED"
  | "REFUND_PROCESSED"
  /** Paid for a booking that was already cancelled or expired (QA-06). */
  | "REFUND_PENDING"
  /** The event, or its effect, was already applied. */
  | "IDEMPOTENT_IGNORE"
  /** Not a valid transition from the payment's current state. */
  | "OUT_OF_ORDER"
  | "AMOUNT_MISMATCH"
  | "EVENT_UNHANDLED"
  | "PAYMENT_NOT_FOUND"
  /** The provider transaction id already belongs to another payment. */
  | "DUPLICATE_TRANSACTION";

export interface WebhookEffect {
  outcome: WebhookOutcome;
  /** New payment status, if it changes. */
  paymentStatus?: PaymentStatus;
  /** Move the consultation PENDING_PAYMENT -> SCHEDULED. */
  scheduleConsultation?: boolean;
}

/**
 * What a verified, validated event does, given the current (locked) state.
 * `amountMatches` means amount and currency both equal the payment's.
 */
export function decideWebhookEffect(facts: {
  event: KnownEvent;
  payment: PaymentStatus;
  consultation: ConsultationStatus;
  amountMatches: boolean;
}): WebhookEffect {
  const { event, payment, consultation, amountMatches } = facts;
  switch (event) {
    case "payment.succeeded": {
      if (payment === P.SUCCESS) return { outcome: "IDEMPOTENT_IGNORE" };
      if (!canPaymentTransition(payment, P.SUCCESS)) {
        return { outcome: "OUT_OF_ORDER" };
      }
      if (!amountMatches) {
        // QA-05: never schedule on a wrong amount.
        return {
          outcome: "AMOUNT_MISMATCH",
          paymentStatus: payment === P.FAILED ? undefined : P.FAILED,
        };
      }
      if (consultation === ConsultationStatus.PENDING_PAYMENT) {
        return {
          outcome: "PAYMENT_SUCCESS",
          paymentStatus: P.SUCCESS,
          scheduleConsultation: true,
        };
      }
      if (consultation === ConsultationStatus.CANCELLED) {
        // QA-06: the money arrived after the booking ended; refund it.
        return { outcome: "REFUND_PENDING", paymentStatus: P.REFUND_PENDING };
      }
      // Already confirmed by an admin override: record the payment only.
      return { outcome: "PAYMENT_SUCCESS", paymentStatus: P.SUCCESS };
    }
    case "payment.failed": {
      if (payment === P.FAILED) return { outcome: "IDEMPOTENT_IGNORE" };
      if (payment === P.INITIATED || payment === P.PENDING) {
        return { outcome: "PAYMENT_FAILED", paymentStatus: P.FAILED };
      }
      return { outcome: "OUT_OF_ORDER" };
    }
    case "refund.processed": {
      if (payment === P.REFUNDED) return { outcome: "IDEMPOTENT_IGNORE" };
      if (payment !== P.REFUND_PENDING) return { outcome: "OUT_OF_ORDER" };
      if (!amountMatches) return { outcome: "AMOUNT_MISMATCH" };
      return { outcome: "REFUND_PROCESSED", paymentStatus: P.REFUNDED };
    }
  }
}
