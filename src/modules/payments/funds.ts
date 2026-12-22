/**
 * Where the money of a paid payment is (Phase 12). Pure: everything is worked
 * out from the payment's refunds and disputes, so the figures always agree.
 */
import {
  ConsultationStatus,
  DisputeStatus,
  PaymentStatus,
  Prisma,
  RefundStatus,
} from "@prisma/client";

type Decimal = Prisma.Decimal;
const zero = () => new Prisma.Decimal(0);

export interface Funds {
  amount: Decimal;
  /** Gone back: processed refunds and lost disputes. */
  returned: Decimal;
  /** Refunds the provider has not finished. */
  refunding: Decimal;
  /** Held back while a bank decides a dispute. */
  disputed: Decimal;
  /** What can still be refunded. */
  available: Decimal;
}

const UNDECIDED: readonly DisputeStatus[] = [
  DisputeStatus.OPEN,
  DisputeStatus.UNDER_REVIEW,
];

export function isUndecided(status: DisputeStatus): boolean {
  return UNDECIDED.includes(status);
}

export function fundsOf(p: {
  amount: Decimal;
  refundedAmount: Decimal;
  refunds: ReadonlyArray<{ amount: Decimal; status: RefundStatus }>;
  disputes: ReadonlyArray<{ amount: Decimal; status: DisputeStatus }>;
}): Funds {
  const sum = (rows: ReadonlyArray<{ amount: Decimal }>) =>
    rows.reduce((total, r) => total.plus(r.amount), zero());
  const refunding = sum(
    p.refunds.filter((r) => r.status === RefundStatus.PENDING),
  );
  const disputed = sum(p.disputes.filter((d) => isUndecided(d.status)));
  const available = p.amount
    .minus(p.refundedAmount)
    .minus(refunding)
    .minus(disputed);
  return {
    amount: p.amount,
    returned: p.refundedAmount,
    refunding,
    disputed,
    available: available.lessThan(0) ? zero() : available,
  };
}

/** Statuses in which we have, or had, the patient's money. */
export const PAID_STATUSES: readonly PaymentStatus[] = [
  PaymentStatus.SUCCESS,
  PaymentStatus.REFUND_PENDING,
  PaymentStatus.REFUNDED,
];

/**
 * The status of a paid payment. A partly refunded one stays SUCCESS; a
 * cancelled booking owes the money until all of it went back, also when the
 * provider refused the refund.
 */
export function paidStatus(
  funds: Funds,
  consultation: ConsultationStatus,
): PaymentStatus {
  if (funds.returned.greaterThanOrEqualTo(funds.amount)) {
    return PaymentStatus.REFUNDED;
  }
  if (
    consultation === ConsultationStatus.CANCELLED ||
    funds.returned.plus(funds.refunding).greaterThanOrEqualTo(funds.amount)
  ) {
    return PaymentStatus.REFUND_PENDING;
  }
  return PaymentStatus.SUCCESS;
}

/** A percentage of an amount, rounded half up to 2 decimals. */
export function percentOf(amount: Decimal, percent: Decimal): Decimal {
  return amount
    .times(percent)
    .dividedBy(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** "500.00" -> 50000. */
export function toMinor(amount: Decimal): number {
  return amount.times(100).toNumber();
}

/** The GST contained in a price that includes it. */
export function splitGst(
  total: Decimal,
  ratePercent: Decimal,
): { taxable: Decimal; gst: Decimal } {
  const taxable = total
    .times(100)
    .dividedBy(ratePercent.plus(100))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return { taxable, gst: total.minus(taxable) };
}
