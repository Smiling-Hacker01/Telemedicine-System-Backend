/**
 * Invoices, which are also the receipt (Phase 12). The worker makes one for
 * every successful payment.
 *
 * Numbers run without gaps within an Indian financial year (April to March):
 * the counter is incremented in the transaction that inserts the invoice, so
 * a failure gives the number back. The PDF is made after that and can be made
 * again; the invoice row, with the names and tax copied into it, is the
 * record.
 */
import { doctorDisplayName } from "../../shared/utils/names.js";
import { randomUUID } from "crypto";
import {
  AuditOutcome,
  PaymentStatus,
  Prisma,
  UserRole,
  type Invoice,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { getJobQueue } from "../../infrastructure/jobs/job-queue.js";
import {
  renderPdf,
  type PdfDocumentSpec,
} from "../../infrastructure/pdf/pdf-renderer.js";
import {
  getObjectStorage,
  type ObjectStorage,
} from "../../infrastructure/storage/object-storage.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  ForbiddenError,
  InvoiceNotReadyError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";
import { splitGst } from "./funds.js";

/** Indian financial years start on 1 April, Indian time. */
const INDIA = "Asia/Kolkata";

export function financialYearOf(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: INDIA,
    year: "numeric",
    month: "numeric",
  }).formatToParts(at);
  const part = (type: string) =>
    Number(parts.find((p) => p.type === type)!.value);
  const start = part("month") >= 4 ? part("year") : part("year") - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

export function invoiceNumber(financialYear: string, sequence: number): string {
  return `INV/${financialYear}/${String(sequence).padStart(6, "0")}`;
}

export function fullName(
  profile: { firstName: string; lastName: string } | null,
  fallback: string,
): string {
  return (
    `${profile?.firstName ?? ""} ${profile?.lastName ?? ""}`.trim() || fallback
  );
}

const paymentInclude = {
  invoice: true,
  consultation: {
    select: {
      bookingReference: true,
      scheduledStartTime: true,
      patient: {
        select: { profile: { select: { firstName: true, lastName: true } } },
      },
      doctor: {
        select: {
          user: {
            select: {
              profile: { select: { firstName: true, lastName: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.PaymentInclude;

type PaymentForInvoice = Prisma.PaymentGetPayload<{
  include: typeof paymentInclude;
}>;

const indianTime = (at: Date) =>
  `${new Intl.DateTimeFormat("en-IN", {
    timeZone: INDIA,
    dateStyle: "long",
    timeStyle: "short",
  }).format(at)} IST`;

/** What is printed. No health data: only that a consultation took place. */
export function invoiceDocument(
  invoice: Invoice,
  payment: PaymentForInvoice,
): PdfDocumentSpec {
  const money = (v: Prisma.Decimal) => `${payment.currency} ${v.toFixed(2)}`;
  const { consultation } = payment;
  return {
    title: "Invoice and receipt",
    createdAt: invoice.issuedAt,
    blocks: [
      {
        type: "keyValue",
        rows: [
          ["Invoice number", invoice.number],
          ["Date", indianTime(invoice.issuedAt)],
        ],
      },
      { type: "heading", text: "From" },
      {
        type: "keyValue",
        rows: [
          ["Name", env.INVOICE_SELLER_NAME],
          ...(env.INVOICE_SELLER_ADDRESS
            ? [["Address", env.INVOICE_SELLER_ADDRESS] as [string, string]]
            : []),
          ...(env.INVOICE_GSTIN
            ? [["GSTIN", env.INVOICE_GSTIN] as [string, string]]
            : []),
        ],
      },
      { type: "heading", text: "To" },
      { type: "keyValue", rows: [["Patient", invoice.patientName]] },
      { type: "heading", text: "Service" },
      {
        type: "keyValue",
        rows: [
          ["Description", `Online consultation with ${invoice.doctorName}`],
          ["Appointment", indianTime(consultation.scheduledStartTime)],
          ["Booking reference", consultation.bookingReference],
          ["SAC", env.INVOICE_SAC_CODE],
        ],
      },
      { type: "heading", text: "Amount" },
      {
        type: "keyValue",
        rows: [
          ["Taxable value", money(invoice.taxableAmount)],
          invoice.gstRate.greaterThan(0)
            ? [
                `GST at ${invoice.gstRate.toString()}%`,
                money(invoice.gstAmount),
              ]
            : ["GST", "Exempt"],
          ["Total", money(invoice.totalAmount)],
        ],
      },
      { type: "heading", text: "Payment received" },
      {
        type: "keyValue",
        rows: [
          ["Transaction", payment.transactionId ?? "Not given"],
          ["Paid on", indianTime(payment.paidAt ?? invoice.issuedAt)],
        ],
      },
      {
        type: "paragraph",
        text: "This document was made by a computer and needs no signature.",
      },
    ],
  };
}

/** Soon after a payment succeeds; the sweep makes it if this is lost. */
export async function queueInvoice(paymentId: string): Promise<void> {
  try {
    await getJobQueue().enqueue(
      "payments.invoice",
      { paymentId },
      { jobId: `invoice.${paymentId}` },
    );
  } catch (err) {
    logger.error(
      { err, paymentId },
      "Could not queue an invoice; the sweep will make it",
    );
  }
}

export class InvoicesService {
  constructor(
    private readonly storage: () => ObjectStorage = getObjectStorage,
  ) {}

  /** Numbers and records the invoice, once per payment. */
  private number(paymentId: string, now: Date): Promise<Invoice | null> {
    return withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
        const payment = await tx.payment.findUnique({
          where: { id: paymentId },
          include: paymentInclude,
        });
        if (!payment) return null;
        if (payment.invoice) return payment.invoice;
        // Cancelled before the invoice was made: nothing was sold.
        if (payment.status !== PaymentStatus.SUCCESS) return null;

        const financialYear = financialYearOf(now);
        const [counter] = await tx.$queryRaw<Array<{ lastNumber: number }>>`
          INSERT INTO invoice_counters ("financialYear", "lastNumber")
          VALUES (${financialYear}, 1)
          ON CONFLICT ("financialYear") DO UPDATE
            SET "lastNumber" = invoice_counters."lastNumber" + 1
          RETURNING "lastNumber"`;
        const sequence = counter!.lastNumber;
        const gstRate = new Prisma.Decimal(env.INVOICE_GST_PERCENT);
        const { taxable, gst } = splitGst(payment.amount, gstRate);
        const { patient, doctor } = payment.consultation;
        return tx.invoice.create({
          data: {
            number: invoiceNumber(financialYear, sequence),
            financialYear,
            sequence,
            paymentId,
            patientName: fullName(patient.profile, "Patient"),
            doctorName: doctorDisplayName(doctor.user.profile) ?? "Doctor",
            totalAmount: payment.amount,
            taxableAmount: taxable,
            gstRate,
            gstAmount: gst,
            issuedAt: now,
          },
        });
      }, TX_LIMITS),
    );
  }

  /** Makes the invoice of a payment and its PDF (worker). Safe to repeat. */
  async issue(paymentId: string, now = new Date()): Promise<Invoice | null> {
    const invoice = await this.number(paymentId, now);
    if (!invoice || invoice.objectKey) return invoice;

    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: paymentInclude,
    });
    const pdf = await renderPdf(invoiceDocument(invoice, payment));
    const objectKey = `invoices/${randomUUID()}`;
    await this.storage().put(objectKey, pdf, "application/pdf");
    const { count } = await prisma.invoice.updateMany({
      where: { id: invoice.id, objectKey: null },
      data: { objectKey },
    });
    // Another worker was faster; keep its copy.
    if (count === 0) await this.storage().delete(objectKey);
    return prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  }

  /** The invoice of a booking, with a link to its PDF: patient or admin. */
  async getForConsultation(
    consultationId: string,
    user: { userId: string; role: UserRole },
    meta: RequestMeta = {},
  ) {
    const c = await prisma.consultation.findUnique({
      where: { id: consultationId },
      select: {
        patientId: true,
        payment: { select: { id: true, status: true, invoice: true } },
      },
    });
    if (!c) throw new NotFoundError("Consultation", consultationId);
    if (c.patientId !== user.userId && user.role !== UserRole.ADMIN) {
      throw new ForbiddenError(
        "You can only see invoices of your own bookings",
      );
    }
    const invoice = c.payment?.invoice;
    if (!invoice?.objectKey) {
      // One that is numbered, or due, will be there in a moment.
      if (invoice || c.payment?.status === PaymentStatus.SUCCESS) {
        throw new InvoiceNotReadyError();
      }
      throw new NotFoundError("Invoice for consultation", consultationId);
    }

    let link;
    try {
      link = await this.storage().presignDownload({
        key: invoice.objectKey,
        expiresInSec: env.FILE_DOWNLOAD_URL_TTL_SEC,
        filename: `${invoice.number.replace(/\//g, "-")}.pdf`,
        contentType: "application/pdf",
      });
    } catch (err) {
      logger.error(
        { err, invoiceId: invoice.id },
        "Could not sign an invoice link",
      );
      throw new ServiceUnavailableError(
        "The invoice cannot be downloaded right now",
      );
    }
    await auditService.record({
      actorId: user.userId,
      actorRole: user.role,
      action: "INVOICE_VIEWED",
      resourceType: "Invoice",
      resourceId: invoice.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: { consultationId, number: invoice.number },
    });
    return { invoice, download: link };
  }
}

export const invoicesService = new InvoicesService();
