/**
 * Phase 12: refunds (by cancellation, for late payments, by administrators),
 * disputes, and the sweep that finishes lost jobs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  DisputeStatus,
  PaymentStatus,
  RefundStatus,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { peekJobQueue } from "../../src/infrastructure/jobs/job-queue.js";
import { MockPaymentProvider } from "../../src/infrastructure/payments/mock-provider.js";
import {
  ProviderRejectedError,
  ProviderUnavailableError,
  type RefundInput,
  type RefundOutcome,
} from "../../src/infrastructure/payments/payment-provider.js";
import { setPaymentProvider } from "../../src/infrastructure/payments/provider-registry.js";
import {
  REFUND_CHECK_AFTER_MS,
  SWEEP_GRACE_MS,
  sweepPayments,
} from "../../src/modules/payments/payments-sweep.js";
import { refundsService } from "../../src/modules/payments/refunds.service.js";
import {
  authHeader,
  buildTestApp,
  RecordingJobQueue,
  signedWebhook,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

/** The mock provider with answers a test chooses. */
class ScriptedProvider extends MockPaymentProvider {
  readonly calls: RefundInput[] = [];
  answer: RefundOutcome["status"] | Error = "pending";
  later: RefundOutcome["status"] = "pending";
  override async refund(input: RefundInput): Promise<RefundOutcome> {
    this.calls.push(input);
    if (this.answer instanceof Error) throw this.answer;
    return { ...(await super.refund(input)), status: this.answer };
  }
  override async refundStatus() {
    return this.later;
  }
}

describe("Phase 12 — refunds and disputes", () => {
  let app: FastifyInstance;
  let admin: User;
  const data = new TestData();
  const provider = new ScriptedProvider();

  beforeAll(async () => {
    app = await buildTestApp();
    admin = await data.createAdmin();
    setPaymentProvider("mock", provider);
  });

  afterAll(async () => {
    setPaymentProvider("mock", null);
    await data.cleanup();
    await app.close();
  });

  async function paid(
    opts: {
      status?: ConsultationStatus;
      paymentStatus?: PaymentStatus;
      fee?: number;
    } = {},
  ) {
    const { user: doctorUser, doctor } = await data.createDoctor({
      fee: opts.fee ?? 500,
    });
    const patient = await data.createPatient();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const b = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      status: opts.status ?? ConsultationStatus.SCHEDULED,
      paymentStatus: opts.paymentStatus ?? PaymentStatus.SUCCESS,
      transactionId: `txn_${uniqueTag()}`,
    });
    return { ...b, patient, doctor, doctorUser };
  }

  const refund = (
    paymentId: string,
    payload: Record<string, unknown> = {},
    opts: { key?: string | null; as?: User } = {},
  ) => {
    const key = opts.key === undefined ? `refund-${uniqueTag()}` : opts.key;
    if (key) data.trackIdempotencyKey(key);
    return app.inject({
      method: "POST",
      url: `/api/v1/admin/payments/${paymentId}/refund`,
      headers: {
        ...authHeader(opts.as ?? admin),
        ...(key ? { "idempotency-key": key } : {}),
      },
      payload: { reason: "Doctor was unwell", ...payload },
    });
  };

  const send = (
    event: string,
    consultationId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const signed = signedWebhook({
      event,
      data: {
        consultationId,
        transactionId: `rfnd_${uniqueTag()}`,
        amount: 500,
        currency: "INR",
        ...extra,
      },
    });
    return app
      .inject({ method: "POST", url: "/api/v1/payments/webhook", ...signed })
      .then((r) => r.json().status as string);
  };

  const state = async (paymentId: string) => {
    const p = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: { refunds: { orderBy: { createdAt: "asc" } }, disputes: true },
    });
    return {
      status: p.status,
      returned: p.refundedAmount.toFixed(2),
      refunds: p.refunds.map((r) => [r.amount.toFixed(2), r.status]),
      rows: p.refunds,
      disputes: p.disputes,
    };
  };

  const queued = (refundId: string) =>
    (peekJobQueue() as RecordingJobQueue).jobs.filter(
      (j) => j.id === `refund.${refundId}`,
    ).length;

  const audits = (resourceId: string, action: string) =>
    prisma.auditLog.count({ where: { resourceId, action } });

  describe("an administrator's refund", () => {
    it("part, then the rest: the provider's webhook settles each", async () => {
      const { payment, consultation, patient } = await paid();
      const first = await refund(payment.id, { amount: 120.5 });
      expect(first.statusCode).toBe(202);
      const row = first.json().data.refund;
      expect(row).toMatchObject({
        paymentId: payment.id,
        amount: "120.50",
        cause: "ADMIN",
        status: "PENDING",
        reason: "Doctor was unwell",
        requestedById: admin.id,
      });
      expect(queued(row.id)).toBe(1);
      expect(await audits(payment.id, "PAYMENT_REFUND_REQUESTED")).toBe(1);

      expect(await refundsService.submit(row.id)).toBe("sent");
      expect(provider.calls.at(-1)).toEqual({
        refundId: row.id,
        transactionId: payment.transactionId,
        amountMinor: 12050,
        currency: "INR",
      });
      // Sent once; asking again does nothing.
      expect(await refundsService.submit(row.id)).toBe("skipped");

      // Matched by our own id; the wrong amount is refused.
      const event = { refundId: row.id, amount: 120.5 };
      expect(
        await send("refund.processed", consultation.id, {
          ...event,
          amount: 100,
        }),
      ).toBe("AMOUNT_MISMATCH");
      expect(await send("refund.processed", consultation.id, event)).toBe(
        "REFUND_PROCESSED",
      );
      expect(await send("refund.processed", consultation.id, event)).toBe(
        "IDEMPOTENT_IGNORE",
      );
      expect(await send("refund.failed", consultation.id, event)).toBe(
        "OUT_OF_ORDER",
      );
      expect(await state(payment.id)).toMatchObject({
        status: "SUCCESS",
        returned: "120.50",
        refunds: [["120.50", "PROCESSED"]],
      });

      // No amount: everything that is left.
      const rest = await refund(payment.id);
      expect(rest.json().data.refund.amount).toBe("379.50");
      expect((await state(payment.id)).status).toBe("REFUND_PENDING");
      // Paid is not reported twice while the money is on its way back.
      expect(
        await send("payment.succeeded", consultation.id, {
          transactionId: payment.transactionId,
        }),
      ).toBe("OUT_OF_ORDER");
      expect((await state(payment.id)).status).toBe("REFUND_PENDING");
      expect(
        await send("refund.processed", consultation.id, { amount: 379.5 }),
      ).toBe("REFUND_PROCESSED");
      expect(await state(payment.id)).toMatchObject({
        status: "REFUNDED",
        returned: "500.00",
      });
      const again = await refund(payment.id);
      expect(again.statusCode).toBe(409);
      expect(again.json().errorCode).toBe("PAYMENT_NOT_REFUNDABLE");

      // The patient sees it, without what administrators wrote.
      const mine = await app.inject({
        method: "GET",
        url: "/api/v1/payments/my",
        headers: authHeader(patient),
      });
      expect(mine.json()).toMatchObject({
        meta: { total: 1 },
        data: [
          {
            paymentId: payment.id,
            status: "REFUNDED",
            refundedAmount: "500.00",
            bookingReference: consultation.bookingReference,
            invoiceNumber: null,
          },
        ],
      });
      expect(mine.json().data[0].refunds).toHaveLength(2);
      expect(mine.body).not.toContain("Doctor was unwell");
      expect(mine.body).not.toContain(admin.id);
      expect(mine.json().data[0]).not.toHaveProperty("patientId");
    });

    it("refuses too much, nothing, bad input and payments that were never paid", async () => {
      const { payment } = await paid();
      const over = await refund(payment.id, { amount: 500.01 });
      expect(over.statusCode).toBe(400);
      expect(over.json().errors).toEqual({ available: "500.00" });
      for (const bad of [
        { amount: 0 },
        { amount: -5 },
        { amount: 1.234 },
        { reason: "short" },
        { reason: undefined },
        { extra: true },
      ]) {
        expect(
          (await refund(payment.id, bad)).statusCode,
          JSON.stringify(bad),
        ).toBe(400);
      }
      const keyless = await refund(payment.id, {}, { key: null });
      expect(keyless.statusCode).toBe(400);
      expect(keyless.json().detail).toContain("Idempotency-Key");
      expect(
        (await refund("00000000-0000-4000-8000-000000000000")).statusCode,
      ).toBe(404);
      expect((await state(payment.id)).refunds).toEqual([]);

      const unpaid = await paid({
        status: ConsultationStatus.PENDING_PAYMENT,
        paymentStatus: PaymentStatus.PENDING,
      });
      expect((await refund(unpaid.payment.id)).json().errorCode).toBe(
        "PAYMENT_NOT_REFUNDABLE",
      );
    });

    it("is for administrators with MFA only", async () => {
      const { payment, patient, doctorUser } = await paid();
      for (const as of [patient, doctorUser]) {
        expect((await refund(payment.id, {}, { as })).statusCode).toBe(403);
      }
      const noMfa = await app.inject({
        method: "POST",
        url: `/api/v1/admin/payments/${payment.id}/refund`,
        headers: {
          ...authHeader(admin, { mfaVerified: false }),
          "idempotency-key": `k-${uniqueTag()}`,
        },
        payload: { reason: "Doctor was unwell" },
      });
      expect(noMfa.statusCode).toBe(403);
      expect((await state(payment.id)).refunds).toEqual([]);
    });

    it("the same key refunds once, also when the stored reply is gone", async () => {
      const { payment } = await paid();
      const other = await paid();
      const key = `refund-${uniqueTag()}`;
      const a = await refund(payment.id, { amount: 100 }, { key });
      const b = await refund(payment.id, { amount: 100 }, { key });
      expect(b.json().data.refund.id).toBe(a.json().data.refund.id);

      await prisma.idempotencyRecord.deleteMany({ where: { key } });
      const c = await refund(payment.id, { amount: 100 }, { key });
      expect(c.statusCode).toBe(202);
      expect(c.json().data.refund.id).toBe(a.json().data.refund.id);
      for (const [id, amount] of [
        [payment.id, 200],
        [other.payment.id, 100],
      ] as const) {
        await prisma.idempotencyRecord.deleteMany({ where: { key } });
        expect((await refund(id, { amount }, { key })).statusCode).toBe(422);
      }
      expect((await state(payment.id)).refunds).toEqual([
        ["100.00", "PENDING"],
      ]);
      expect(await audits(payment.id, "PAYMENT_REFUND_REQUESTED")).toBe(1);
    });

    it("parallel refunds never add up to more than was paid", async () => {
      const { payment } = await paid();
      const replies = await Promise.all(
        Array.from({ length: 5 }, () => refund(payment.id, { amount: 200 })),
      );
      expect(replies.map((r) => r.statusCode).sort()).toEqual([
        202, 202, 400, 400, 400,
      ]);
      expect((await state(payment.id)).refunds).toHaveLength(2);
    });
  });

  describe("the provider's answers", () => {
    const open = async () => {
      const b = await paid();
      const id = (await refund(b.payment.id)).json().data.refund.id as string;
      return { ...b, refundId: id };
    };

    it("a direct 'processed' settles at once; its webhook is then ignored", async () => {
      const { payment, consultation, refundId } = await open();
      provider.answer = "processed";
      try {
        expect(await refundsService.submit(refundId)).toBe("sent");
      } finally {
        provider.answer = "pending";
      }
      expect(await state(payment.id)).toMatchObject({
        status: "REFUNDED",
        returned: "500.00",
      });
      expect(await audits(payment.id, "PAYMENT_REFUNDED")).toBe(1);
      expect(
        await send("refund.processed", consultation.id, { refundId }),
      ).toBe("IDEMPOTENT_IGNORE");
      expect(await audits(payment.id, "PAYMENT_REFUNDED")).toBe(1);
    });

    it("a refusal fails the refund, frees the money and is on record", async () => {
      const { payment, refundId } = await open();
      provider.answer = new ProviderRejectedError("Balance too low");
      try {
        expect(await refundsService.submit(refundId)).toBe("failed");
      } finally {
        provider.answer = "pending";
      }
      const s = await state(payment.id);
      expect(s).toMatchObject({ status: "SUCCESS", returned: "0.00" });
      expect(s.rows[0]).toMatchObject({
        status: RefundStatus.FAILED,
        failureReason: "Balance too low",
      });
      expect(await audits(payment.id, "PAYMENT_REFUND_FAILED")).toBe(1);
      // Never retried by itself, but the administrator can ask again.
      expect(await refundsService.submit(refundId)).toBe("skipped");
      expect((await refund(payment.id)).statusCode).toBe(202);
    });

    it("an outage leaves it pending, so the job is retried", async () => {
      const { payment, refundId } = await open();
      provider.answer = new ProviderUnavailableError("down");
      try {
        await expect(refundsService.submit(refundId)).rejects.toThrow("down");
      } finally {
        provider.answer = "pending";
      }
      expect((await state(payment.id)).refunds).toEqual([
        ["500.00", "PENDING"],
      ]);
      expect(await refundsService.submit(refundId)).toBe("sent");
    });

    it("a payment without a transaction can't be refunded at the provider", async () => {
      const { payment, refundId } = await open();
      await prisma.payment.update({
        where: { id: payment.id },
        data: { transactionId: null },
      });
      expect(await refundsService.submit(refundId)).toBe("failed");
      expect(await refundsService.submit(uniqueUuid())).toBe("skipped");
    });

    it("refund.failed by webhook keeps the reason", async () => {
      const { payment, consultation, refundId } = await open();
      expect(
        await send("refund.failed", consultation.id, {
          refundId,
          failureReason: "Account closed",
        }),
      ).toBe("REFUND_FAILED");
      const s = await state(payment.id);
      expect(s.status).toBe("SUCCESS");
      expect(s.rows[0]).toMatchObject({ failureReason: "Account closed" });
      expect(await audits(payment.id, "PAYMENT_REFUND_FAILED")).toBe(1);
    });
  });

  describe("cancelling a paid booking", () => {
    const cancel = (id: string, user: User) =>
      app.inject({
        method: "POST",
        url: `/api/v1/bookings/${id}/cancel`,
        headers: authHeader(user),
        payload: { cancellationReason: "Can't make it" },
      });

    it("refunds what is left and queues it", async () => {
      const { payment, consultation, patient } = await paid();
      const part = (await refund(payment.id, { amount: 50 })).json().data
        .refund;
      expect((await cancel(consultation.id, patient)).statusCode).toBe(200);
      const s = await state(payment.id);
      expect(s).toMatchObject({
        status: "REFUND_PENDING",
        refunds: [
          ["50.00", "PENDING"],
          ["450.00", "PENDING"],
        ],
      });
      expect(s.rows[1]!.cause).toBe("CANCELLATION");
      expect(queued(s.rows[1]!.id)).toBe(1);

      // Two are waiting: an event that names neither is not guessed, even
      // when its amount fits one of them.
      for (const amount of [450, 50]) {
        expect(
          await send("refund.processed", consultation.id, { amount }),
        ).toBe("AMOUNT_MISMATCH");
      }
      expect(
        await send("refund.processed", consultation.id, {
          refundId: s.rows[1]!.id,
          amount: 450,
        }),
      ).toBe("REFUND_PROCESSED");
      expect((await state(payment.id)).status).toBe("REFUND_PENDING");
      expect(
        await send("refund.processed", consultation.id, {
          refundId: part.id,
          amount: 50,
        }),
      ).toBe("REFUND_PROCESSED");
      expect((await state(payment.id)).status).toBe("REFUNDED");
    });

    it("still owes the money when the refund fails", async () => {
      const { payment, consultation, patient } = await paid();
      await cancel(consultation.id, patient);
      await send("refund.failed", consultation.id);
      expect(await state(payment.id)).toMatchObject({
        status: "REFUND_PENDING",
        refunds: [["500.00", "FAILED"]],
      });
      expect((await refund(payment.id)).statusCode).toBe(202);
      expect(await send("refund.processed", consultation.id)).toBe(
        "REFUND_PROCESSED",
      );
      expect((await state(payment.id)).status).toBe("REFUNDED");
    });

    it("money that arrives after the cancellation goes straight back", async () => {
      const b = await paid({
        status: ConsultationStatus.PENDING_PAYMENT,
        paymentStatus: PaymentStatus.PENDING,
      });
      await prisma.payment.update({
        where: { id: b.payment.id },
        data: { transactionId: null },
      });
      await cancel(b.consultation.id, b.patient);
      expect((await state(b.payment.id)).refunds).toEqual([]);
      expect(await send("payment.succeeded", b.consultation.id)).toBe(
        "REFUND_PENDING",
      );
      const s = await state(b.payment.id);
      expect(s).toMatchObject({
        status: "REFUND_PENDING",
        refunds: [["500.00", "PENDING"]],
      });
      expect(s.rows[0]!.cause).toBe("LATE_PAYMENT");
      expect(queued(s.rows[0]!.id)).toBe(1);
    });
  });

  describe("disputes", () => {
    const dispute = (
      consultationId: string,
      disputeId: string,
      status: DisputeStatus,
      amount = 500,
    ) =>
      send("dispute.updated", consultationId, {
        disputeId,
        status,
        amount,
        reason: "Not as described",
      });
    const adminCall = (
      method: "GET" | "POST" | "PATCH",
      url: string,
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        method,
        url: `/api/v1/admin${url}`,
        headers: authHeader(admin),
        payload,
      });

    it("from the provider: holds the money, and a lost one takes it", async () => {
      const { payment, consultation } = await paid();
      const id = `disp_${uniqueTag()}`;
      expect(await dispute(consultation.id, id, "OPEN", 300)).toBe(
        "DISPUTE_UPDATED",
      );
      const over = await refund(payment.id, { amount: 201 });
      expect(over.json().errors).toEqual({ available: "200.00" });

      expect(await dispute(consultation.id, id, "UNDER_REVIEW", 300)).toBe(
        "DISPUTE_UPDATED",
      );
      expect(await dispute(consultation.id, id, "LOST", 299)).toBe(
        "AMOUNT_MISMATCH",
      );
      expect(await dispute(consultation.id, id, "LOST", 300)).toBe(
        "DISPUTE_UPDATED",
      );
      expect(await dispute(consultation.id, id, "LOST", 300)).toBe(
        "IDEMPOTENT_IGNORE",
      );
      expect(await dispute(consultation.id, id, "OPEN", 300)).toBe(
        "OUT_OF_ORDER",
      );
      expect(await state(payment.id)).toMatchObject({
        status: "SUCCESS",
        returned: "300.00",
        disputes: [{ status: "LOST", resolvedAt: expect.any(Date) }],
      });
      expect((await refund(payment.id)).json().data.refund.amount).toBe(
        "200.00",
      );
    });

    it("only a decision reopens a refund, not a dispute moving on", async () => {
      const { payment, consultation, patient } = await paid();
      const id = `disp_${uniqueTag()}`;
      await dispute(consultation.id, id, "OPEN", 300);
      await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${consultation.id}/cancel`,
        headers: authHeader(patient),
        payload: { cancellationReason: "Can't make it" },
      });
      await send("refund.failed", consultation.id, { amount: 200 });
      expect((await state(payment.id)).refunds).toEqual([["200.00", "FAILED"]]);
      await dispute(consultation.id, id, "UNDER_REVIEW", 300);
      expect((await state(payment.id)).refunds).toHaveLength(1);
      await dispute(consultation.id, id, "WON", 300);
      expect((await state(payment.id)).refunds).toEqual([
        ["200.00", "FAILED"],
        ["500.00", "PENDING"],
      ]);
    });

    it("all of it disputed: nothing to refund until the bank decides", async () => {
      const { payment, consultation, patient } = await paid();
      const id = `disp_${uniqueTag()}`;
      await dispute(consultation.id, id, "OPEN");
      const no = await refund(payment.id);
      expect(no.statusCode).toBe(409);
      expect(no.json().detail).toContain("dispute");

      // Cancelled meanwhile: owed, but not refunded yet...
      const gone = await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${consultation.id}/cancel`,
        headers: authHeader(patient),
        payload: { cancellationReason: "Can't make it" },
      });
      expect(gone.statusCode).toBe(200);
      expect(await state(payment.id)).toMatchObject({
        status: "REFUND_PENDING",
        refunds: [],
      });
      // ...and refunded once the bank gives the money back to us.
      await dispute(consultation.id, id, "WON");
      const s = await state(payment.id);
      expect(s.refunds).toEqual([["500.00", "PENDING"]]);
      expect(queued(s.rows[0]!.id)).toBe(1);
    });

    it("lost while a refund was on its way: the books stop at the price", async () => {
      const { payment, consultation } = await paid();
      const refundId = (await refund(payment.id)).json().data.refund.id;
      await dispute(consultation.id, `disp_${uniqueTag()}`, "LOST");
      expect((await state(payment.id)).status).toBe("REFUNDED");
      expect(
        await send("refund.processed", consultation.id, { refundId }),
      ).toBe("REFUND_PROCESSED");
      expect(await state(payment.id)).toMatchObject({
        status: "REFUNDED",
        returned: "500.00",
      });
    });

    it("refuses one on an unpaid payment, or for more than was paid", async () => {
      const unpaid = await paid({
        status: ConsultationStatus.PENDING_PAYMENT,
        paymentStatus: PaymentStatus.PENDING,
      });
      expect(await dispute(unpaid.consultation.id, "disp_x", "OPEN")).toBe(
        "OUT_OF_ORDER",
      );
      const { consultation } = await paid();
      expect(await dispute(consultation.id, "disp_y", "OPEN", 501)).toBe(
        "AMOUNT_MISMATCH",
      );
    });

    it("recorded and decided by hand, but never one the provider decides", async () => {
      const { payment, consultation } = await paid();
      const url = `/payments/${payment.id}/disputes`;
      const body = { amount: 200, reason: "Bank letter 17" };
      const made = await adminCall("POST", url, body);
      expect(made.statusCode).toBe(201);
      const { id } = made.json().data.dispute;
      expect(made.json().data.dispute).toMatchObject({
        amount: "200.00",
        status: "OPEN",
        providerDisputeId: null,
      });
      expect(
        (await adminCall("POST", url, { ...body, amount: 301 })).statusCode,
      ).toBe(400);

      const patch = (p: Record<string, unknown>, at = id) =>
        adminCall("PATCH", `/disputes/${at}`, p);
      expect((await patch({})).statusCode).toBe(400);
      expect(
        (await patch({ note: "Sent papers" })).json().data.dispute,
      ).toEqual(
        expect.objectContaining({ note: "Sent papers", status: "OPEN" }),
      );
      const lost = await patch({ status: "LOST" });
      expect(lost.json().data.dispute).toMatchObject({
        status: "LOST",
        note: "Sent papers",
      });
      expect((await state(payment.id)).returned).toBe("200.00");
      expect((await patch({ status: "WON" })).statusCode).toBe(409);
      expect((await patch({ note: "x" }, uniqueUuid())).statusCode).toBe(404);
      expect(await audits(id, "DISPUTE_UPDATED")).toBe(2);

      await dispute(consultation.id, `disp_${uniqueTag()}`, "OPEN", 100);
      const list = await adminCall(
        "GET",
        `/disputes?paymentId=${payment.id}&status=OPEN`,
      );
      expect(list.json().meta.total).toBe(1);
      const theirs = list.json().data[0];
      expect((await patch({ status: "WON" }, theirs.id)).statusCode).toBe(409);
      expect((await patch({ note: "Watching" }, theirs.id)).statusCode).toBe(
        200,
      );
    });
  });

  describe("the payment sweep", () => {
    const later = (ms: number) => new Date(Date.now() + ms);

    it("sends refunds whose job was lost, after a moment's grace", async () => {
      const { payment } = await paid({ status: ConsultationStatus.CANCELLED });
      const id = (await refund(payment.id)).json().data.refund.id;
      const only = { onlyPaymentIds: [payment.id] };
      expect(await sweepPayments(new Date(), only)).toMatchObject({
        refunds: 0,
      });
      const at = later(SWEEP_GRACE_MS + 1000);
      expect(await sweepPayments(at, only)).toMatchObject({
        refunds: 1,
        failed: 0,
      });
      expect(
        (await prisma.refund.findUniqueOrThrow({ where: { id } }))
          .providerRefundId,
      ).toMatch(/^mock_rfnd_/);
      expect(await sweepPayments(at, only)).toMatchObject({ refunds: 0 });
    });

    it("asks about a refund whose webhook never came", async () => {
      const { payment } = await paid();
      const id = (await refund(payment.id)).json().data.refund.id;
      await refundsService.submit(id);
      const only = { onlyPaymentIds: [payment.id] };
      const at = later(REFUND_CHECK_AFTER_MS + 60_000);
      // One failure never stops the rest; here the provider has no news yet.
      expect(await sweepPayments(at, only)).toMatchObject({ checked: 1 });
      expect((await state(payment.id)).status).toBe("REFUND_PENDING");
      provider.later = "processed";
      try {
        await sweepPayments(at, only);
      } finally {
        provider.later = "pending";
      }
      expect((await state(payment.id)).status).toBe("REFUNDED");
      expect(await refundsService.check(id)).toBe("settled");
    });

    it("counts what it could not do and carries on", async () => {
      const { payment } = await paid();
      await refund(payment.id);
      provider.answer = new ProviderUnavailableError("down");
      try {
        expect(
          await sweepPayments(later(SWEEP_GRACE_MS + 1000), {
            onlyPaymentIds: [payment.id],
          }),
        ).toMatchObject({ failed: 1, refunds: 0 });
      } finally {
        provider.answer = "pending";
      }
    });
  });
});

function uniqueUuid(): string {
  return `00000000-0000-4000-8000-${uniqueTag()}`;
}
