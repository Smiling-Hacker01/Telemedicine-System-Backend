/**
 * Phase 4 integration tests: payment initiation, status, the sandbox and the
 * signed webhook (signature, validation, dedup, state machine, races).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ConsultationStatus, PaymentStatus, SlotStatus } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { env } from "../../src/config/environment.js";
import { createApp } from "../../src/app/create-app.js";
import { expireUnpaidBookings } from "../../src/modules/bookings/booking-maintenance.js";
import {
  authHeader,
  buildTestApp,
  minutesFromNow,
  signedWebhook,
  TestData,
  uniqueTag,
  webhookSignature,
} from "../helpers/index.js";

type U = Parameters<typeof authHeader>[0];

describe("Phase 4 — payments", () => {
  let app: FastifyInstance;
  const data = new TestData();

  const send = (signed: { payload: string; headers: Record<string, string> }) =>
    app.inject({
      method: "POST",
      url: "/api/v1/payments/webhook",
      headers: signed.headers,
      payload: signed.payload,
    });

  async function booking(
    opts: {
      status?: ConsultationStatus;
      paymentStatus?: PaymentStatus;
      paymentDueAt?: Date;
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
      status: opts.status,
      paymentStatus: opts.paymentStatus,
      paymentDueAt: opts.paymentDueAt,
    });
    return { ...b, patient, doctor, doctorUser, slot };
  }

  const event = (
    name: string,
    consultationId: string,
    extra: Record<string, unknown> = {},
    eventId?: string,
  ) =>
    signedWebhook({
      event: name,
      eventId,
      data: {
        consultationId,
        transactionId: `txn_${uniqueTag()}`,
        amount: 500,
        currency: "INR",
        ...extra,
      },
    });

  const state = async (consultationId: string) => {
    const c = await prisma.consultation.findUniqueOrThrow({
      where: { id: consultationId },
      include: { payment: true },
    });
    return { consultation: c, payment: c.payment! };
  };

  const auditCount = (paymentId: string, action: string) =>
    prisma.auditLog.count({ where: { resourceId: paymentId, action } });

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  describe("webhook transport and signature (QA-22)", () => {
    it("refuses a missing, malformed, wrong-secret, stale or future signature with 401", async () => {
      const { consultation } = await booking();
      const good = event("payment.succeeded", consultation.id);
      const now = Math.floor(Date.now() / 1000);
      const variants: Array<Record<string, string>> = [
        { "content-type": "application/json" },
        { ...good.headers, "x-amrutam-signature": "deadbeef" },
        { ...good.headers, "x-amrutam-signature": `t=${now},v1=xyz` },
        {
          ...good.headers,
          "x-amrutam-signature": webhookSignature(good.payload, {
            secret: "x".repeat(40),
          }),
        },
        {
          ...good.headers,
          "x-amrutam-signature": webhookSignature(good.payload, {
            timestamp: now - env.PAYMENT_WEBHOOK_TOLERANCE_SEC - 5,
          }),
        },
        {
          ...good.headers,
          "x-amrutam-signature": webhookSignature(good.payload, {
            timestamp: now + env.PAYMENT_WEBHOOK_TOLERANCE_SEC + 5,
          }),
        },
      ];
      for (const headers of variants) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/payments/webhook",
          headers,
          payload: good.payload,
        });
        expect(res.statusCode, JSON.stringify(headers)).toBe(401);
      }
      expect((await state(consultation.id)).payment.status).toBe(
        PaymentStatus.INITIATED,
      );
    });

    it("a one-byte change to the body breaks the signature", async () => {
      const { consultation } = await booking();
      const good = event("payment.succeeded", consultation.id);
      const tampered = good.payload.replace('"amount":500', '"amount":501');
      expect(tampered).not.toBe(good.payload);
      const res = await send({ payload: tampered, headers: good.headers });
      expect(res.statusCode).toBe(401);
    });

    it("accepts any of several v1 signatures (secret rotation)", async () => {
      const { consultation } = await booking();
      const good = event("payment.succeeded", consultation.id);
      const t = Math.floor(Date.now() / 1000);
      const old = webhookSignature(good.payload, {
        timestamp: t,
        secret: "o".repeat(40),
      }).split(",")[1];
      const current = webhookSignature(good.payload, { timestamp: t }).split(
        ",",
      )[1];
      const res = await send({
        payload: good.payload,
        headers: {
          ...good.headers,
          "x-amrutam-signature": `t=${t},${old},${current}`,
        },
      });
      expect(res.json().status).toBe("PAYMENT_SUCCESS");
    });

    it("checks the signature before looking at the body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/payments/webhook",
        headers: { "content-type": "application/json" },
        payload: "{not json",
      });
      expect(res.statusCode).toBe(401);
    });

    it("signed but invalid bodies are 400/415/413, never 500 (QA-05)", async () => {
      const { consultation } = await booking();
      const signRaw = (raw: string, contentType = "application/json") => ({
        payload: raw,
        headers: {
          "content-type": contentType,
          "x-amrutam-signature": webhookSignature(raw),
        },
      });
      const notJson = await send(signRaw("{not json"));
      expect([notJson.statusCode, notJson.json().errorCode]).toEqual([
        400,
        "MALFORMED_JSON_BODY",
      ]);
      expect((await send(signRaw('{"a":1}', "text/plain"))).statusCode).toBe(
        415,
      );
      const cases = [
        { event: "payment.succeeded", eventId: "e1" },
        { event: "payment.succeeded", eventId: "", data: {} },
        {
          event: "payment.succeeded",
          eventId: `e_${uniqueTag()}`,
          data: {
            consultationId: consultation.id,
            transactionId: "t",
            amount: 500.001,
            currency: "INR",
          },
        },
        {
          event: "payment.succeeded",
          eventId: `e_${uniqueTag()}`,
          data: {
            consultationId: consultation.id,
            transactionId: "t",
            amount: 500,
            currency: "inr",
          },
        },
        {
          event: "payment.succeeded",
          eventId: `e_${uniqueTag()}`,
          data: {
            consultationId: consultation.id,
            transactionId: "t",
            amount: -5,
            currency: "INR",
          },
        },
        {
          event: "payment.succeeded",
          eventId: `e_${uniqueTag()}`,
          data: {
            consultationId: "nope",
            transactionId: "t",
            amount: 500,
            currency: "INR",
          },
        },
        {
          event: "refund.processed",
          eventId: `e_${uniqueTag()}`,
          data: {
            consultationId: consultation.id,
            amount: 500,
            currency: "INR",
          },
        },
      ];
      for (const body of cases) {
        const res = await send(signRaw(JSON.stringify(body)));
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
        expect(res.json().errorCode).toBe("REQUEST_VALIDATION_FAILED");
      }
      const big = await send(
        signRaw(
          JSON.stringify({
            event: "x",
            eventId: "big",
            data: { pad: "x".repeat(70_000) },
          }),
        ),
      );
      expect(big.statusCode).toBe(413);
      expect((await state(consultation.id)).payment.status).toBe(
        PaymentStatus.INITIATED,
      );
    });
  });

  describe("webhook events", () => {
    it("payment.succeeded schedules the booking, records the event and audits it", async () => {
      const { consultation, payment } = await booking({
        paymentDueAt: minutesFromNow(10),
      });
      const evt = event("payment.succeeded", consultation.id, {
        transactionId: `txn_ok_${uniqueTag()}`,
      });
      const res = await send(evt);
      expect(res.json()).toEqual({ received: true, status: "PAYMENT_SUCCESS" });
      const s = await state(consultation.id);
      expect(s.consultation.status).toBe(ConsultationStatus.SCHEDULED);
      expect(s.consultation.paymentDueAt).toBeNull();
      expect(s.payment.status).toBe(PaymentStatus.SUCCESS);
      expect(s.payment.transactionId).toBe(
        JSON.parse(evt.payload).data.transactionId,
      );
      const rec = await prisma.paymentWebhookEvent.findUniqueOrThrow({
        where: { eventId: JSON.parse(evt.payload).eventId },
      });
      expect(rec).toMatchObject({
        paymentId: payment.id,
        outcome: "PAYMENT_SUCCESS",
        eventType: "payment.succeeded",
      });
      expect(await auditCount(payment.id, "PAYMENT_SUCCEEDED")).toBe(1);
    });

    it("QA-41: a redelivered eventId is ignored, also when 5 copies arrive at once", async () => {
      const { consultation, payment } = await booking();
      const evt = event("payment.succeeded", consultation.id);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => send(evt)),
      );
      const statuses = results.map((r) => r.json().status).sort();
      expect(statuses).toEqual([
        "IDEMPOTENT_IGNORE",
        "IDEMPOTENT_IGNORE",
        "IDEMPOTENT_IGNORE",
        "IDEMPOTENT_IGNORE",
        "PAYMENT_SUCCESS",
      ]);
      expect((await send(evt)).json().status).toBe("IDEMPOTENT_IGNORE");
      expect(await auditCount(payment.id, "PAYMENT_SUCCEEDED")).toBe(1);
      // A different eventId with the same effect is also a no-op.
      expect(
        (await send(event("payment.succeeded", consultation.id))).json().status,
      ).toBe("IDEMPOTENT_IGNORE");
    });

    it("QA-05: a wrong amount or currency fails the payment and keeps the booking unpaid; a correct retry then succeeds", async () => {
      for (const extra of [
        { amount: 1 },
        { amount: 499.99 },
        { currency: "USD" },
      ]) {
        const { consultation, payment } = await booking();
        expect(
          (
            await send(event("payment.succeeded", consultation.id, extra))
          ).json().status,
        ).toBe("AMOUNT_MISMATCH");
        const s = await state(consultation.id);
        expect(s.consultation.status).toBe(ConsultationStatus.PENDING_PAYMENT);
        expect(s.payment.status).toBe(PaymentStatus.FAILED);
        expect(s.payment.transactionId).toBeNull();
        expect(s.payment.metadata).toMatchObject({
          failureReason: "AMOUNT_MISMATCH",
        });
        expect(await auditCount(payment.id, "PAYMENT_AMOUNT_MISMATCH")).toBe(1);
        expect(
          (await send(event("payment.succeeded", consultation.id))).json()
            .status,
        ).toBe("PAYMENT_SUCCESS");
      }
    });

    it("compares money exactly at 2 decimals", async () => {
      const { consultation } = await booking({ fee: 1234.5 });
      expect(
        (
          await send(
            event("payment.succeeded", consultation.id, { amount: 1234.5 }),
          )
        ).json().status,
      ).toBe("PAYMENT_SUCCESS");
    });

    it("QA-21: failed -> succeeded is a retry; failed after success is ignored and audited", async () => {
      const { consultation, payment } = await booking();
      const failed = await send(
        event("payment.failed", consultation.id, {
          failureReason: "Card declined",
        }),
      );
      expect(failed.json().status).toBe("PAYMENT_FAILED");
      let s = await state(consultation.id);
      expect(s.payment.status).toBe(PaymentStatus.FAILED);
      expect(s.payment.metadata).toMatchObject({
        failureReason: "Card declined",
      });
      expect(s.consultation.status).toBe(ConsultationStatus.PENDING_PAYMENT);
      expect(
        (await send(event("payment.failed", consultation.id))).json().status,
      ).toBe("IDEMPOTENT_IGNORE");

      expect(
        (await send(event("payment.succeeded", consultation.id))).json().status,
      ).toBe("PAYMENT_SUCCESS");
      s = await state(consultation.id);
      expect(s.payment.metadata).not.toHaveProperty("failureReason");

      expect(
        (await send(event("payment.failed", consultation.id))).json().status,
      ).toBe("OUT_OF_ORDER");
      expect((await state(consultation.id)).payment.status).toBe(
        PaymentStatus.SUCCESS,
      );
      expect(await auditCount(payment.id, "PAYMENT_EVENT_OUT_OF_ORDER")).toBe(
        1,
      );
    });

    it("QA-06: success after cancellation or expiry refunds instead of resurrecting the booking", async () => {
      // Cancelled by the patient.
      const a = await booking();
      await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${a.consultation.id}/cancel`,
        headers: authHeader(a.patient),
        payload: { cancellationReason: "Changed my mind" },
      });
      expect(
        (await send(event("payment.succeeded", a.consultation.id))).json()
          .status,
      ).toBe("REFUND_PENDING");
      let s = await state(a.consultation.id);
      expect(s.consultation.status).toBe(ConsultationStatus.CANCELLED);
      expect(s.payment.status).toBe(PaymentStatus.REFUND_PENDING);
      expect(
        await auditCount(a.payment.id, "PAYMENT_SUCCEEDED_AFTER_CANCELLATION"),
      ).toBe(1);

      // Expired by the job.
      const b = await booking({ paymentDueAt: minutesFromNow(-1) });
      await expireUnpaidBookings(new Date(), { onlyIds: [b.consultation.id] });
      expect(
        (await send(event("payment.succeeded", b.consultation.id))).json()
          .status,
      ).toBe("REFUND_PENDING");
      s = await state(b.consultation.id);
      expect(s.consultation.status).toBe(ConsultationStatus.CANCELLED);
      expect(s.payment.status).toBe(PaymentStatus.REFUND_PENDING);
    });

    it("a webhook takes the slot lock before touching the payment (no deadlock with cancel or expiry)", async () => {
      // A cancellation or the expiry job holds the slot, then locks the
      // payment FOR UPDATE. The webhook must queue on the slot without first
      // taking any lock on the payment (its event row's foreign key used to
      // take KEY SHARE on it, and the two deadlocked).
      const { consultation, payment, slot } = await booking({
        paymentStatus: PaymentStatus.PENDING,
      });
      let webhook: ReturnType<typeof send> | undefined;
      let paymentLockMs = -1;
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM availability_slots WHERE id = ${slot.id}::uuid FOR UPDATE`;
          webhook = send(event("payment.succeeded", consultation.id));
          // Let the webhook reach its transaction and block on the slot.
          await new Promise((r) => setTimeout(r, 400));
          const started = Date.now();
          await tx.$queryRaw`SELECT id FROM payments WHERE id = ${payment.id}::uuid FOR UPDATE`;
          paymentLockMs = Date.now() - started;
        },
        { timeout: 10_000 },
      );
      // Free at once (before: blocked until Postgres broke the deadlock, 1 s).
      expect(paymentLockMs).toBeGreaterThanOrEqual(0);
      expect(paymentLockMs).toBeLessThan(300);
      const res = await webhook!;
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("PAYMENT_SUCCESS");
    });

    it("a payment that lands after the hold expired but before the job ran still wins", async () => {
      const { consultation, slot } = await booking({
        paymentDueAt: minutesFromNow(-1),
      });
      expect(
        (await send(event("payment.succeeded", consultation.id))).json().status,
      ).toBe("PAYMENT_SUCCESS");
      await expireUnpaidBookings(new Date(), { onlyIds: [consultation.id] });
      expect((await state(consultation.id)).consultation.status).toBe(
        ConsultationStatus.SCHEDULED,
      );
      expect(
        (
          await prisma.availabilitySlot.findUniqueOrThrow({
            where: { id: slot.id },
          })
        ).status,
      ).toBe(SlotStatus.BOOKED);
    });

    it("refund.processed completes a pending refund; anything else is ignored", async () => {
      const pending = await booking({
        status: ConsultationStatus.CANCELLED,
        paymentStatus: PaymentStatus.REFUND_PENDING,
      });
      const wrong = await send(
        event("refund.processed", pending.consultation.id, { amount: 10 }),
      );
      expect(wrong.json().status).toBe("AMOUNT_MISMATCH");
      expect((await state(pending.consultation.id)).payment.status).toBe(
        PaymentStatus.REFUND_PENDING,
      );
      const refundId = `rfnd_${uniqueTag()}`;
      const ok = await send(
        event("refund.processed", pending.consultation.id, {
          transactionId: refundId,
        }),
      );
      expect(ok.json().status).toBe("REFUND_PROCESSED");
      const s = await state(pending.consultation.id);
      expect(s.payment.status).toBe(PaymentStatus.REFUNDED);
      expect(s.payment.refundedAmount.equals(s.payment.amount)).toBe(true);
      expect(
        await prisma.refund.findMany({ where: { paymentId: s.payment.id } }),
      ).toMatchObject([{ providerRefundId: refundId, status: "PROCESSED" }]);
      expect(
        (await send(event("refund.processed", pending.consultation.id))).json()
          .status,
      ).toBe("IDEMPOTENT_IGNORE");

      const paid = await booking({
        status: ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      expect(
        (await send(event("refund.processed", paid.consultation.id))).json()
          .status,
      ).toBe("OUT_OF_ORDER");
      expect((await state(paid.consultation.id)).payment.status).toBe(
        PaymentStatus.SUCCESS,
      );
    });

    it("unknown events and unknown payments are acknowledged once, not retried forever", async () => {
      const unknown = signedWebhook({
        event: "payment.disputed",
        data: { anything: true },
      });
      expect((await send(unknown)).json().status).toBe("EVENT_UNHANDLED");
      expect((await send(unknown)).json().status).toBe("IDEMPOTENT_IGNORE");
      const orphan = event(
        "payment.succeeded",
        "00000000-0000-4000-8000-000000000000",
      );
      const res = await send(orphan);
      expect([res.statusCode, res.json().status]).toEqual([
        200,
        "PAYMENT_NOT_FOUND",
      ]);
    });

    it("refuses a paymentId that belongs to another consultation", async () => {
      const a = await booking();
      const b = await booking();
      const res = await send(
        event("payment.succeeded", a.consultation.id, {
          paymentId: b.payment.id,
        }),
      );
      expect(res.statusCode).toBe(400);
      expect((await state(a.consultation.id)).payment.status).toBe(
        PaymentStatus.INITIATED,
      );
      expect((await state(b.consultation.id)).payment.status).toBe(
        PaymentStatus.INITIATED,
      );
    });

    it("a transaction id already used by another payment is refused without changing anything", async () => {
      const a = await booking();
      const b = await booking();
      const txn = `txn_dup_${uniqueTag()}`;
      await send(
        event("payment.succeeded", a.consultation.id, { transactionId: txn }),
      );
      const res = await send(
        event("payment.succeeded", b.consultation.id, { transactionId: txn }),
      );
      expect(res.json().status).toBe("DUPLICATE_TRANSACTION");
      expect((await state(b.consultation.id)).payment.status).toBe(
        PaymentStatus.INITIATED,
      );
    });

    it("QA-19: cancellation racing a success webhook always ends CANCELLED with a refund pending", async () => {
      for (let i = 0; i < 5; i++) {
        const b = await booking();
        const [cancel, hook] = await Promise.all([
          app.inject({
            method: "POST",
            url: `/api/v1/bookings/${b.consultation.id}/cancel`,
            headers: authHeader(b.patient),
            payload: { cancellationReason: "Racing the webhook" },
          }),
          send(event("payment.succeeded", b.consultation.id)),
        ]);
        expect(cancel.statusCode).toBe(200);
        expect(["PAYMENT_SUCCESS", "REFUND_PENDING"]).toContain(
          hook.json().status,
        );
        const s = await state(b.consultation.id);
        expect(s.consultation.status).toBe(ConsultationStatus.CANCELLED);
        expect(s.payment.status).toBe(PaymentStatus.REFUND_PENDING);
        expect(
          (
            await prisma.availabilitySlot.findUniqueOrThrow({
              where: { id: b.slot.id },
            })
          ).status,
        ).toBe(SlotStatus.AVAILABLE);
      }
    });
  });

  describe("initiate (QA-38)", () => {
    const initiate = (user: U, consultationId: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/payments/initiate",
        headers: authHeader(user),
        payload: { consultationId },
      });

    it("moves the payment to PENDING once; repeats and parallel calls return the same intent", async () => {
      const { consultation, payment, patient } = await booking({
        paymentDueAt: minutesFromNow(10),
      });
      const results = await Promise.all(
        Array.from({ length: 5 }, () => initiate(patient, consultation.id)),
      );
      for (const r of results) {
        expect(r.statusCode).toBe(200);
        expect(r.json().data).toMatchObject({
          paymentId: payment.id,
          status: "PENDING",
          amount: "500.00",
          currency: "INR",
          sandboxCompleteUrl: `/api/v1/payments/sandbox/${payment.id}/complete`,
        });
      }
      expect(new Date(results[0]!.json().data.payBy).getTime()).toBeGreaterThan(
        Date.now(),
      );
      expect(await auditCount(payment.id, "PAYMENT_INITIATED")).toBe(1);
    });

    it("others get 403: another patient, the doctor, an admin", async () => {
      const { consultation, doctorUser } = await booking();
      expect(
        (await initiate(await data.createPatient(), consultation.id))
          .statusCode,
      ).toBe(403);
      expect((await initiate(doctorUser, consultation.id)).statusCode).toBe(
        403,
      );
      expect(
        (await initiate(await data.createAdmin(), consultation.id)).statusCode,
      ).toBe(403);
    });

    it("refuses paid, cancelled and expired bookings; a failed payment can be retried", async () => {
      const paid = await booking({
        status: ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      expect(
        (await initiate(paid.patient, paid.consultation.id)).json().errorCode,
      ).toBe("INVALID_STATE_TRANSITION");
      const cancelled = await booking({ status: ConsultationStatus.CANCELLED });
      expect(
        (await initiate(cancelled.patient, cancelled.consultation.id))
          .statusCode,
      ).toBe(409);
      const expired = await booking({ paymentDueAt: minutesFromNow(-1) });
      expect(
        (await initiate(expired.patient, expired.consultation.id)).json()
          .errorCode,
      ).toBe("PAYMENT_HOLD_EXPIRED");
      const failed = await booking({ paymentStatus: PaymentStatus.FAILED });
      const retry = await initiate(failed.patient, failed.consultation.id);
      expect(retry.json().data.status).toBe("PENDING");
      expect(
        (await initiate(failed.patient, "00000000-0000-4000-8000-000000000000"))
          .statusCode,
      ).toBe(404);
    });
  });

  describe("status polling (QA-08)", () => {
    const poll = (user: U, consultationId: string) =>
      app.inject({
        method: "GET",
        url: `/api/v1/payments/consultation/${consultationId}`,
        headers: authHeader(user),
      });

    it("the patient, the doctor and admins can poll; others get 403", async () => {
      const { consultation, patient, doctorUser } = await booking();
      for (const u of [patient, doctorUser, await data.createAdmin()]) {
        const res = await poll(u, consultation.id);
        expect(res.statusCode).toBe(200);
        expect(res.json().data.payment).toMatchObject({
          status: "INITIATED",
          consultationStatus: "PENDING_PAYMENT",
          amount: "500.00",
        });
      }
      expect(
        (await poll(await data.createPatient(), consultation.id)).statusCode,
      ).toBe(403);
      expect(
        (await poll((await data.createDoctor()).user, consultation.id))
          .statusCode,
      ).toBe(403);
      expect(
        (await poll(patient, "00000000-0000-4000-8000-000000000000"))
          .statusCode,
      ).toBe(404);
    });

    it("reflects the webhook outcome, including the failure reason", async () => {
      const { consultation, patient } = await booking();
      await send(
        event("payment.failed", consultation.id, {
          failureReason: "Insufficient funds",
        }),
      );
      const res = await poll(patient, consultation.id);
      expect(res.json().data.payment).toMatchObject({
        status: "FAILED",
        failureReason: "Insufficient funds",
      });
    });
  });

  describe("sandbox (QA-08)", () => {
    const complete = (user: U, paymentId: string, outcome: string) =>
      app.inject({
        method: "POST",
        url: `/api/v1/payments/sandbox/${paymentId}/complete`,
        headers: authHeader(user),
        payload: { outcome },
      });

    it("drives the real webhook: failure, then success, then refund after cancellation", async () => {
      const { consultation, payment, patient } = await booking();
      expect(
        (await complete(patient, payment.id, "failure")).json().status,
      ).toBe("PAYMENT_FAILED");
      expect(
        (await complete(patient, payment.id, "success")).json().status,
      ).toBe("PAYMENT_SUCCESS");
      expect((await state(consultation.id)).consultation.status).toBe(
        ConsultationStatus.SCHEDULED,
      );
      await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${consultation.id}/cancel`,
        headers: authHeader(patient),
        payload: { cancellationReason: "Feeling better" },
      });
      expect((await state(consultation.id)).payment.status).toBe(
        PaymentStatus.REFUND_PENDING,
      );
      expect(
        (await complete(await data.createAdmin(), payment.id, "refund")).json()
          .status,
      ).toBe("REFUND_PROCESSED");
      expect((await state(consultation.id)).payment.status).toBe(
        PaymentStatus.REFUNDED,
      );
    });

    it("is limited to the payer and admins", async () => {
      const { payment, doctorUser } = await booking();
      expect(
        (await complete(await data.createPatient(), payment.id, "success"))
          .statusCode,
      ).toBe(403);
      expect(
        (await complete(doctorUser, payment.id, "success")).statusCode,
      ).toBe(403);
    });

    it("does not exist in production", async () => {
      const previous = env.NODE_ENV;
      env.NODE_ENV = "production";
      let prod: FastifyInstance | undefined;
      try {
        prod = await createApp();
        await prod.ready();
      } finally {
        env.NODE_ENV = previous;
      }
      try {
        expect(
          prod.hasRoute({
            method: "POST",
            url: "/api/v1/payments/sandbox/:id/complete",
          }),
        ).toBe(false);
        expect(
          prod.hasRoute({ method: "POST", url: "/api/v1/payments/webhook" }),
        ).toBe(true);
        expect(
          app.hasRoute({
            method: "POST",
            url: "/api/v1/payments/sandbox/:id/complete",
          }),
        ).toBe(true);
      } finally {
        await prod.close();
      }
    });
  });
});
