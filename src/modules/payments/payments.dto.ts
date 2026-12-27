import { doctorDisplayName } from "../../shared/utils/names.js";
import { z } from "zod";
import {
  ConsultationStatus,
  DisputeStatus,
  LedgerEntryType,
  PaymentStatus,
  RefundCause,
  RefundStatus,
  type Invoice,
  type Refund,
} from "@prisma/client";
import { dateTime, decimalString } from "../../shared/http/response-schemas.js";
import type { LedgerEntryView } from "./ledger.service.js";
import { publicPayment, type PaymentRecord } from "./payments.service.js";
import { fundsOf } from "./funds.js";

/** A payment as the booking's parties see it; provider internals stay out. */
export const paymentViewSchema = z.object({
  paymentId: z.string(),
  consultationId: z.string(),
  status: z.nativeEnum(PaymentStatus),
  amount: z.string(),
  /** What went back so far: refunds and lost disputes. */
  refundedAmount: z.string(),
  currency: z.string(),
  provider: z.string(),
  transactionId: z.string().nullable(),
  failureReason: z.string().nullable(),
  paidAt: dateTime.nullable(),
  updatedAt: dateTime,
});

export const initiatedPaymentSchema = paymentViewSchema.extend({
  bookingReference: z.string(),
  payBy: dateTime,
  /** Open the provider's checkout with this. */
  checkout: z.object({
    provider: z.string(),
    orderId: z.string(),
    /** The provider's public key id; null with the mock provider. */
    keyId: z.string().nullable(),
    /** In paise. */
    amountMinor: z.number().int(),
    currency: z.string(),
  }),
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

export const refundSchema = z.object({
  id: z.string(),
  amount: decimalString,
  cause: z.nativeEnum(RefundCause),
  status: z.nativeEnum(RefundStatus),
  createdAt: dateTime,
  settledAt: dateTime.nullable(),
});

/** With what only administrators see: who said what. */
export const adminRefundSchema = refundSchema.extend({
  paymentId: z.string(),
  reason: z.string(),
  failureReason: z.string().nullable(),
  providerRefundId: z.string().nullable(),
  requestedById: z.string().nullable(),
});

/** One line of a payment history. */
export const paymentRecordSchema = paymentViewSchema.extend({
  bookingReference: z.string(),
  consultationStatus: z.nativeEnum(ConsultationStatus),
  scheduledStartTime: dateTime,
  doctor: z.object({ id: z.string(), name: z.string() }),
  invoiceNumber: z.string().nullable(),
  refunds: z.array(refundSchema),
  createdAt: dateTime,
});

export const disputeSchema = z.object({
  id: z.string(),
  paymentId: z.string(),
  providerDisputeId: z.string().nullable(),
  amount: decimalString,
  reason: z.string(),
  status: z.nativeEnum(DisputeStatus),
  respondBy: dateTime.nullable(),
  note: z.string().nullable(),
  resolvedAt: dateTime.nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

/**
 * Where a paid payment's money is, worked out by the same rule the refund and
 * dispute endpoints apply, so a dialog can show what is left exactly.
 */
export const fundsSchema = z.object({
  /** Gone back: processed refunds and lost disputes. */
  returned: decimalString,
  /** Refunds the provider has not finished. */
  refunding: decimalString,
  /** Held back while a bank decides a dispute. */
  disputed: decimalString,
  /** What can still be refunded or disputed. */
  available: decimalString,
});

export const adminPaymentRecordSchema = paymentRecordSchema.extend({
  patientId: z.string(),
  refunds: z.array(adminRefundSchema),
  disputes: z.array(disputeSchema),
  funds: fundsSchema,
});

export function toAdminRefund(r: Refund): z.output<typeof adminRefundSchema> {
  return {
    id: r.id,
    paymentId: r.paymentId,
    amount: r.amount,
    cause: r.cause,
    status: r.status,
    reason: r.reason,
    failureReason: r.failureReason,
    providerRefundId: r.providerRefundId,
    requestedById: r.requestedById,
    createdAt: r.createdAt,
    settledAt: r.settledAt,
  };
}

/** Holds the admin fields too; a patient's route schema drops them. */
export function toPaymentRecord(
  p: PaymentRecord,
): z.output<typeof adminPaymentRecordSchema> {
  const c = p.consultation;
  const { returned, refunding, disputed, available } = fundsOf(p);
  return {
    ...publicPayment(p),
    bookingReference: c.bookingReference,
    consultationStatus: c.status,
    scheduledStartTime: c.scheduledStartTime,
    patientId: c.patientId,
    doctor: {
      id: c.doctor.id,
      name: doctorDisplayName(c.doctor.user.profile) ?? "Doctor",
    },
    invoiceNumber: p.invoice?.number ?? null,
    refunds: p.refunds.map(toAdminRefund),
    disputes: p.disputes,
    funds: { returned, refunding, disputed, available },
    createdAt: p.createdAt,
  };
}

export const invoiceSchema = z.object({
  number: z.string(),
  issuedAt: dateTime,
  taxableAmount: decimalString,
  gstRate: decimalString,
  gstAmount: decimalString,
  totalAmount: decimalString,
  /** A short-lived link to the PDF. */
  download: z.object({ url: z.string(), expiresAt: dateTime }),
});

export function toInvoiceDto(
  invoice: Invoice,
  download: { url: string; expiresAt: Date },
): z.output<typeof invoiceSchema> {
  return {
    number: invoice.number,
    issuedAt: invoice.issuedAt,
    taxableAmount: invoice.taxableAmount,
    gstRate: invoice.gstRate,
    gstAmount: invoice.gstAmount,
    totalAmount: invoice.totalAmount,
    download,
  };
}

export const ledgerEntrySchema = z.object({
  id: z.string(),
  type: z.nativeEnum(LedgerEntryType),
  consultationId: z.string(),
  bookingReference: z.string(),
  consultationStatus: z.nativeEnum(ConsultationStatus),
  scheduledStartTime: dateTime,
  /** What the patient paid; negative when it went back. */
  grossAmount: decimalString,
  feePercent: decimalString,
  platformFee: decimalString,
  netAmount: decimalString,
  status: z.enum(["PENDING", "SETTLED"]),
  payout: z.object({ reference: z.string(), paidAt: dateTime }).nullable(),
  createdAt: dateTime,
});

export function toLedgerEntry(
  e: LedgerEntryView,
): z.output<typeof ledgerEntrySchema> {
  return {
    id: e.id,
    type: e.type,
    consultationId: e.consultationId,
    bookingReference: e.consultation.bookingReference,
    consultationStatus: e.consultation.status,
    scheduledStartTime: e.consultation.scheduledStartTime,
    grossAmount: e.grossAmount,
    feePercent: e.feePercent,
    platformFee: e.platformFee,
    netAmount: e.netAmount,
    status: e.payout ? "SETTLED" : "PENDING",
    payout: e.payout && {
      reference: e.payout.reference,
      paidAt: e.payout.createdAt,
    },
    createdAt: e.createdAt,
  };
}

export const earningsSummarySchema = z.object({
  currency: z.string(),
  /** Still to be paid out; below zero when refunds outweigh new earnings. */
  pending: decimalString,
  settled: decimalString,
  total: decimalString,
  platformFeePercent: decimalString,
});

export const payoutSchema = z.object({
  id: z.string(),
  doctorId: z.string(),
  amount: decimalString,
  entryCount: z.number().int(),
  reference: z.string(),
  createdAt: dateTime,
});

export const doctorBalanceSchema = z.object({
  doctorId: z.string(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  owed: decimalString,
  entryCount: z.number().int(),
});
