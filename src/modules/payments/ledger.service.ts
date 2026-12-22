/**
 * What the platform owes its doctors (Phase 12).
 *
 * A consultation that took place (or whose patient did not come) earns the
 * doctor its price less the platform's fee. Entries are only added: a refund
 * or a lost dispute takes its part back with a negative entry, also after the
 * earning was paid out. An administrator records each bank transfer, which
 * claims the entries it covers.
 */
import {
  AuditOutcome,
  ConsultationStatus,
  LedgerEntryType,
  PaymentStatus,
  Prisma,
  UserRole,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import {
  isUniqueViolation,
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import {
  ConflictError,
  DoctorProfileRequiredError,
  NotFoundError,
  PayoutMismatchError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";
import { percentOf } from "./funds.js";
import type { LockedPayment, Tx } from "./locked-payment.js";

/** Consultations that earn the doctor money. */
export const EARNING_STATUSES: readonly ConsultationStatus[] = [
  ConsultationStatus.COMPLETED,
  ConsultationStatus.NO_SHOW,
];

const zero = () => new Prisma.Decimal(0);

export const ledgerEntryInclude = {
  consultation: {
    select: { bookingReference: true, scheduledStartTime: true, status: true },
  },
  payout: { select: { reference: true, createdAt: true } },
} satisfies Prisma.DoctorLedgerEntryInclude;

export type LedgerEntryView = Prisma.DoctorLedgerEntryGetPayload<{
  include: typeof ledgerEntryInclude;
}>;

export class LedgerService {
  /**
   * Credits the doctor once the consultation is over and paid, whichever
   * happens last. The payment must be locked. Safe to call again.
   */
  async accrue(tx: Tx, payment: LockedPayment): Promise<boolean> {
    if (!EARNING_STATUSES.includes(payment.consultation.status)) return false;
    if (
      payment.status !== PaymentStatus.SUCCESS &&
      payment.status !== PaymentStatus.REFUND_PENDING
    ) {
      return false;
    }
    const earned = await tx.doctorLedgerEntry.findFirst({
      where: { paymentId: payment.id, type: LedgerEntryType.EARNING },
      select: { id: true },
    });
    if (earned) return false;

    const gross = payment.amount.minus(payment.refundedAmount);
    const feePercent = new Prisma.Decimal(env.PLATFORM_FEE_PERCENT);
    const platformFee = percentOf(gross, feePercent);
    await tx.doctorLedgerEntry.create({
      data: {
        doctorId: payment.consultation.doctorId,
        consultationId: payment.consultationId,
        paymentId: payment.id,
        type: LedgerEntryType.EARNING,
        grossAmount: gross,
        feePercent,
        platformFee,
        netAmount: gross.minus(platformFee),
      },
    });
    return true;
  }

  /**
   * Takes back the doctor's share of money that went back to the patient.
   * Nothing to do when the consultation never earned. The payment must be
   * locked. Fees are worked out on what remains, so returning everything in
   * parts ends at exactly zero.
   */
  async reverse(
    tx: Tx,
    paymentId: string,
    returned: Prisma.Decimal,
    source: { refundId: string } | { disputeId: string },
  ): Promise<void> {
    const entries = await tx.doctorLedgerEntry.findMany({
      where: { paymentId },
    });
    const earning = entries.find((e) => e.type === LedgerEntryType.EARNING);
    if (!earning) return;
    const before = entries.reduce((s, e) => s.plus(e.grossAmount), zero());
    const gross = Prisma.Decimal.min(returned, before);
    if (gross.lessThanOrEqualTo(0)) return;
    const fee = percentOf(before, earning.feePercent).minus(
      percentOf(before.minus(gross), earning.feePercent),
    );
    await tx.doctorLedgerEntry.create({
      data: {
        doctorId: earning.doctorId,
        consultationId: earning.consultationId,
        paymentId,
        type: LedgerEntryType.REVERSAL,
        grossAmount: gross.negated(),
        feePercent: earning.feePercent,
        platformFee: fee.negated(),
        netAmount: gross.minus(fee).negated(),
        ...source,
      },
    });
  }

  async doctorIdOf(userId: string): Promise<string> {
    const doctor = await prisma.doctor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!doctor) throw new DoctorProfileRequiredError();
    return doctor.id;
  }

  async listEntries(
    doctorId: string,
    q: { page: number; limit: number; status?: "PENDING" | "SETTLED" },
  ) {
    const where: Prisma.DoctorLedgerEntryWhereInput = {
      doctorId,
      ...(q.status
        ? { payoutId: q.status === "PENDING" ? null : { not: null } }
        : {}),
    };
    const [items, total] = await prisma.$transaction(
      [
        prisma.doctorLedgerEntry.findMany({
          where,
          include: ledgerEntryInclude,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
        }),
        prisma.doctorLedgerEntry.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total };
  }

  async summary(doctorId: string) {
    const [pending, settled] = await prisma.$transaction(
      [
        prisma.doctorLedgerEntry.aggregate({
          where: { doctorId, payoutId: null },
          _sum: { netAmount: true },
        }),
        prisma.doctorLedgerEntry.aggregate({
          where: { doctorId, payoutId: { not: null } },
          _sum: { netAmount: true },
        }),
      ],
      SNAPSHOT_READ,
    );
    const owed = pending._sum.netAmount ?? zero();
    const paidOut = settled._sum.netAmount ?? zero();
    return {
      currency: "INR",
      pending: owed,
      settled: paidOut,
      total: owed.plus(paidOut),
      platformFeePercent: new Prisma.Decimal(env.PLATFORM_FEE_PERCENT),
    };
  }

  /** What each doctor is owed now, largest first; settled doctors are left out. */
  async balances({ page, limit }: { page: number; limit: number }) {
    const owed = Prisma.sql`
      SELECT e."doctorId", SUM(e."netAmount") AS owed,
             COUNT(*)::int AS "entryCount"
      FROM doctor_ledger_entries e
      WHERE e."payoutId" IS NULL
      GROUP BY e."doctorId"
      HAVING SUM(e."netAmount") <> 0`;
    const [items, [count]] = await prisma.$transaction(
      [
        prisma.$queryRaw<
          Array<{
            doctorId: string;
            firstName: string | null;
            lastName: string | null;
            owed: Prisma.Decimal;
            entryCount: number;
          }>
        >`
          SELECT b.*, p."firstName", p."lastName"
          FROM (${owed}) b
          JOIN doctors d ON d.id = b."doctorId"
          LEFT JOIN profiles p ON p."userId" = d."userId"
          ORDER BY b.owed DESC, b."doctorId"
          LIMIT ${limit}::int OFFSET ${(page - 1) * limit}::int`,
        prisma.$queryRaw<Array<{ total: number }>>`
          SELECT COUNT(*)::int AS total FROM (${owed}) b`,
      ],
      SNAPSHOT_READ,
    );
    return { items, total: count!.total };
  }

  /**
   * Records a transfer that settles everything the doctor is owed. The amount
   * must be exactly that: a refund that came in since the administrator looked
   * makes it a 409 instead of a wrong book.
   */
  async recordPayout(
    adminId: string,
    input: { doctorId: string; amount: number; reference: string },
    meta: RequestMeta = {},
  ) {
    let payout;
    try {
      payout = await withTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          // Payouts to one doctor queue up here.
          const doctors = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM doctors WHERE id = ${input.doctorId}::uuid FOR UPDATE`;
          if (!doctors[0]) throw new NotFoundError("Doctor", input.doctorId);
          const entries = await tx.doctorLedgerEntry.findMany({
            where: { doctorId: input.doctorId, payoutId: null },
            select: { id: true, netAmount: true },
          });
          const owed = entries.reduce((s, e) => s.plus(e.netAmount), zero());
          const amount = new Prisma.Decimal(input.amount.toFixed(2));
          if (!owed.equals(amount)) {
            throw new PayoutMismatchError(
              `This doctor is owed ${owed.toFixed(2)}, not ${amount.toFixed(2)}`,
              owed.toFixed(2),
            );
          }
          const created = await tx.payout.create({
            data: {
              doctorId: input.doctorId,
              amount,
              entryCount: entries.length,
              reference: input.reference,
              recordedById: adminId,
            },
          });
          await tx.doctorLedgerEntry.updateMany({
            where: { id: { in: entries.map((e) => e.id) } },
            data: { payoutId: created.id },
          });
          return created;
        }, TX_LIMITS),
      );
    } catch (err) {
      if (isUniqueViolation(err, "reference")) {
        throw new ConflictError("A payout with this reference already exists");
      }
      throw err;
    }
    await auditService.record({
      actorId: adminId,
      actorRole: UserRole.ADMIN,
      action: "PAYOUT_RECORDED",
      resourceType: "Payout",
      resourceId: payout.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: {
        doctorId: payout.doctorId,
        amount: payout.amount.toFixed(2),
        entryCount: payout.entryCount,
        reference: payout.reference,
      },
    });
    return payout;
  }

  async listPayouts(q: { page: number; limit: number; doctorId?: string }) {
    const where = { doctorId: q.doctorId };
    const [items, total] = await prisma.$transaction(
      [
        prisma.payout.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
        }),
        prisma.payout.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total };
  }
}

export const ledgerService = new LedgerService();
