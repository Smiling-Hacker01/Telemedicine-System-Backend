/**
 * Phase 4 regression tests: payments & webhook.
 */
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { ConsultationStatus, PaymentStatus } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { env } from "../../src/config/environment.js";
import { generateHmacSignature } from "../../src/shared/security/crypto.js";
import {
  authHeader,
  buildTestApp,
  knownBug,
  signedWebhook,
  TestData,
} from "../helpers/index.js";

describe("Phase 4 — payments & webhook", () => {
  let app: FastifyInstance;
  const data = new TestData();

  async function pendingBooking(
    opts: { status?: ConsultationStatus; paymentStatus?: PaymentStatus } = {},
  ) {
    const { doctor } = await data.createDoctor({ fee: 500 });
    const patient = await data.createPatient();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const booking = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      ...opts,
    });
    return { ...booking, patient, doctor, slot };
  }

  const sendWebhook = (signed: {
    payload: string;
    headers: Record<string, string>;
  }) =>
    app.inject({
      method: "POST",
      url: "/api/v1/payments/webhook",
      headers: signed.headers,
      payload: signed.payload,
    });

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  knownBug(
    "QA-05a: a signed webhook whose amount does not match the payment does not schedule the consultation",
    async () => {
      const { consultation } = await pendingBooking();
      await sendWebhook(
        signedWebhook({
          event: "payment.succeeded",
          data: {
            consultationId: consultation.id,
            transactionId: `txn_${consultation.id}`,
            amount: 1,
            currency: "INR",
          },
        }),
      );
      const after = await prisma.consultation.findUniqueOrThrow({
        where: { id: consultation.id },
        include: { payment: true },
      });
      expect(after.status).toBe(ConsultationStatus.PENDING_PAYMENT);
      expect(after.payment?.status).not.toBe(PaymentStatus.SUCCESS);
    },
  );

  knownBug(
    "QA-05b: a signed webhook with a malformed payload returns 400, not 500",
    async () => {
      const res = await sendWebhook(
        signedWebhook({ event: "payment.succeeded", data: { nonsense: true } }),
      );
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-06: a late payment.succeeded does not resurrect a cancelled consultation",
    async () => {
      const { consultation } = await pendingBooking({
        status: ConsultationStatus.CANCELLED,
      });
      await sendWebhook(
        signedWebhook({
          event: "payment.succeeded",
          data: {
            consultationId: consultation.id,
            transactionId: `txn_${consultation.id}`,
            amount: 500,
            currency: "INR",
          },
        }),
      );
      const after = await prisma.consultation.findUniqueOrThrow({
        where: { id: consultation.id },
      });
      expect(after.status).toBe(ConsultationStatus.CANCELLED);
    },
  );

  knownBug(
    "QA-21: an out-of-order payment.failed does not overwrite a successful payment",
    async () => {
      const { consultation, payment } = await pendingBooking({
        status: ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      await sendWebhook(
        signedWebhook({
          event: "payment.failed",
          data: {
            consultationId: consultation.id,
            transactionId: `txn_f_${consultation.id}`,
            amount: 500,
            failureReason: "late",
          },
        }),
      );
      const after = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      });
      expect(after.status).toBe(PaymentStatus.SUCCESS);
    },
  );

  knownBug(
    "QA-22: the webhook signature is verified over the exact raw bytes received",
    async () => {
      const { consultation } = await pendingBooking();
      const raw = `{ "event": "payment.succeeded", "eventId": "evt_ws_${consultation.id}",\n  "data": { "consultationId": "${consultation.id}", "transactionId": "txn_ws_${consultation.id}", "amount": 500, "currency": "INR" } }`;
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/payments/webhook",
        headers: {
          "content-type": "application/json",
          "x-amrutam-signature": generateHmacSignature(
            raw,
            env.PAYMENT_WEBHOOK_SECRET,
          ),
        },
        payload: raw,
      });
      expect(res.statusCode).toBe(200);
    },
  );

  knownBug(
    "QA-38: initiating payment for someone else's booking returns 403, not 401",
    async () => {
      const { consultation } = await pendingBooking();
      const stranger = await data.createPatient();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/payments/initiate",
        headers: authHeader(stranger),
        payload: { consultationId: consultation.id },
      });
      expect(res.statusCode).toBe(403);
    },
  );

  knownBug(
    "QA-41: refund.processed is handled instead of being ignored",
    async () => {
      const { consultation } = await pendingBooking({
        status: ConsultationStatus.CANCELLED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      const res = await sendWebhook(
        signedWebhook({
          event: "refund.processed",
          data: {
            consultationId: consultation.id,
            transactionId: `rfnd_${consultation.id}`,
            amount: 500,
            currency: "INR",
          },
        }),
      );
      expect(res.json().status).not.toBe("EVENT_UNHANDLED");
    },
  );

  knownBug(
    "QA-08: the patient can poll payment status for their consultation",
    async () => {
      const { consultation, patient } = await pendingBooking();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/payments/consultation/${consultation.id}`,
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(200);
    },
  );
});
