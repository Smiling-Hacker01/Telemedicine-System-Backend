/** A payment with everything that decides where its money is, locked. */
import { Prisma } from "@prisma/client";
import { fundsOf, PAID_STATUSES, paidStatus } from "./funds.js";

export type Tx = Prisma.TransactionClient;

const include = {
  consultation: { select: { id: true, status: true, doctorId: true } },
  refunds: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  disputes: true,
} satisfies Prisma.PaymentInclude;

export type LockedPayment = Prisma.PaymentGetPayload<{
  include: typeof include;
}>;

/**
 * Locks consultation, then payment (after the slot, if the caller holds it:
 * the order used everywhere). Null when there is no such payment.
 */
export async function lockPayment(
  tx: Tx,
  paymentId: string,
): Promise<LockedPayment | null> {
  await tx.$queryRaw`
    SELECT c.id FROM consultations c
    JOIN payments p ON p."consultationId" = c.id
    WHERE p.id = ${paymentId}::uuid
    FOR UPDATE OF c`;
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
  return tx.payment.findUnique({ where: { id: paymentId }, include });
}

/** Re-reads a payment this transaction has already locked. */
export function rereadPayment(
  tx: Tx,
  paymentId: string,
): Promise<LockedPayment> {
  return tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include });
}

/** Brings the status in line after a refund, a dispute or the booking changed. */
export async function restatePayment(
  tx: Tx,
  paymentId: string,
): Promise<LockedPayment> {
  const payment = await rereadPayment(tx, paymentId);
  if (!PAID_STATUSES.includes(payment.status)) return payment;
  const status = paidStatus(fundsOf(payment), payment.consultation.status);
  if (status !== payment.status) {
    await tx.payment.update({ where: { id: paymentId }, data: { status } });
  }
  return { ...payment, status };
}
