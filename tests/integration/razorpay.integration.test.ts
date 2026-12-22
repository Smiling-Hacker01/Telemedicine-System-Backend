/**
 * Phase 12: the Razorpay adapter against a local server that behaves as the
 * documentation says, then the whole payment through the API with it. The
 * last block talks to Razorpay's real test mode and runs only when
 * RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (test keys) are set.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ConsultationStatus, PaymentStatus } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  ProviderRejectedError,
  ProviderUnavailableError,
} from "../../src/infrastructure/payments/payment-provider.js";
import { setPaymentProvider } from "../../src/infrastructure/payments/provider-registry.js";
import { RazorpayProvider } from "../../src/infrastructure/payments/razorpay-provider.js";
import { refundsService } from "../../src/modules/payments/refunds.service.js";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

describe("Razorpay adapter", () => {
  let server: http.Server;
  let provider: RazorpayProvider;
  let seen: Seen[] = [];
  let reply: (req: Seen) => { status: number; body?: unknown; hang?: boolean };
  const settings = {
    keyId: "rzp_test_local",
    keySecret: "local-secret",
    webhookSecret: "local-webhook-secret",
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        const got = {
          method: req.method!,
          url: req.url!,
          headers: req.headers,
          body: raw ? (JSON.parse(raw) as unknown) : undefined,
        };
        seen.push(got);
        const { status, body, hang } = reply(got);
        if (hang) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(typeof body === "string" ? body : JSON.stringify(body));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    provider = new RazorpayProvider({
      ...settings,
      apiUrl: `http://127.0.0.1:${port}/v1`,
      timeoutMs: 5000,
    });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  beforeEach(() => {
    seen = [];
  });

  const order = {
    paymentId: crypto.randomUUID(),
    consultationId: crypto.randomUUID(),
    amountMinor: 50000,
    currency: "INR",
  };
  const refund = {
    refundId: crypto.randomUUID(),
    transactionId: "pay_1",
    amountMinor: 12050,
    currency: "INR",
  };

  it("creates an order that is captured by itself", async () => {
    reply = () => ({ status: 200, body: { id: "order_1", status: "created" } });
    expect(await provider.createOrder(order)).toEqual({
      provider: "razorpay",
      orderId: "order_1",
      keyId: settings.keyId,
      amountMinor: 50000,
      currency: "INR",
    });
    expect(seen).toMatchObject([
      {
        method: "POST",
        url: "/v1/orders",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from("rzp_test_local:local-secret").toString("base64")}`,
        },
        body: {
          amount: 50000,
          currency: "INR",
          receipt: order.paymentId,
          payment_capture: true,
          notes: {
            paymentId: order.paymentId,
            consultationId: order.consultationId,
          },
        },
      },
    ]);
  });

  it("refunds with our id as the key, and repeats itself exactly", async () => {
    reply = () => ({ status: 200, body: { id: "rfnd_1", status: "pending" } });
    expect(await provider.refund(refund)).toEqual({
      providerRefundId: "rfnd_1",
      status: "pending",
    });
    await provider.refund(refund);
    expect(seen[0]).toMatchObject({
      url: "/v1/payments/pay_1/refund",
      headers: { "x-refund-idempotency": refund.refundId },
      body: { amount: 12050, notes: { refundId: refund.refundId } },
    });
    expect(seen[1]!.body).toEqual(seen[0]!.body);
    expect(seen[1]!.headers["x-refund-idempotency"]).toBe(refund.refundId);
  });

  it("asks how a refund is doing", async () => {
    reply = () => ({
      status: 200,
      body: { id: "rfnd_1", status: "processed" },
    });
    expect(
      await provider.refundStatus({
        providerRefundId: "rfnd_1",
        transactionId: "pay_1",
      }),
    ).toBe("processed");
    expect(seen).toMatchObject([
      { method: "GET", url: "/v1/payments/pay_1/refunds/rfnd_1" },
    ]);
  });

  it("tells a refusal from trouble that may pass", async () => {
    const error = { error: { description: "The amount is too high" } };
    reply = () => ({ status: 400, body: error });
    await expect(provider.refund(refund)).rejects.toThrow(
      ProviderRejectedError,
    );
    await expect(provider.refund(refund)).rejects.toThrow(
      "The amount is too high",
    );
    for (const status of [401, 403, 408, 409, 429, 500, 502, 503]) {
      reply = () => ({ status, body: "not json" });
      await expect(provider.refund(refund), `${status}`).rejects.toThrow(
        ProviderUnavailableError,
      );
    }
    // Success without the fields we need, a hang, and nobody there.
    reply = () => ({ status: 200, body: { id: "rfnd_1", status: "maybe" } });
    await expect(provider.refund(refund)).rejects.toThrow("unexpected reply");
    reply = () => ({ status: 200, hang: true });
    const impatient = new RazorpayProvider({
      ...settings,
      apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      timeoutMs: 200,
    });
    await expect(impatient.refund(refund)).rejects.toThrow("not be reached");
    const nowhere = new RazorpayProvider({
      ...settings,
      apiUrl: "http://127.0.0.1:1/v1",
    });
    await expect(nowhere.createOrder(order)).rejects.toThrow(
      ProviderUnavailableError,
    );
    // The secret is in no message.
    for (const e of await Promise.allSettled([nowhere.createOrder(order)])) {
      expect(String((e as PromiseRejectedResult).reason)).not.toContain(
        settings.keySecret,
      );
    }
  });

  describe("through the API", () => {
    let app: FastifyInstance;
    const data = new TestData();

    beforeAll(async () => {
      app = await buildTestApp();
      // The app is configured for the mock; hand it Razorpay instead.
      setPaymentProvider("mock", provider);
      setPaymentProvider("razorpay", provider);
    });
    afterAll(async () => {
      setPaymentProvider("mock", null);
      setPaymentProvider("razorpay", null);
      await data.cleanup();
      await app.close();
    });

    const webhook = (
      event: string,
      payload: unknown,
      eventId = uniqueTag(),
    ) => {
      const raw = JSON.stringify({ entity: "event", event, payload });
      return app.inject({
        method: "POST",
        url: "/api/v1/payments/webhook",
        headers: {
          "content-type": "application/json",
          "x-razorpay-event-id": `ev_${eventId}`,
          "x-razorpay-signature": crypto
            .createHmac("sha256", settings.webhookSecret)
            .update(raw)
            .digest("hex"),
        },
        payload: raw,
      });
    };

    it("order → captured → refund → processed, on Razorpay's own formats", async () => {
      const { doctor } = await data.createDoctor({ fee: 500 });
      const patient = await data.createPatient();
      const admin = await data.createAdmin();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { consultation, payment } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
      });
      const tag = uniqueTag();
      reply = (r) =>
        r.url === "/v1/orders"
          ? { status: 200, body: { id: `order_${tag}` } }
          : {
              status: 200,
              body: { id: `rfnd_${tag}`, status: "processed" },
            };
      const start = () =>
        app.inject({
          method: "POST",
          url: "/api/v1/payments/initiate",
          headers: authHeader(patient),
          payload: { consultationId: consultation.id },
        });
      const first = await start();
      expect(first.json().data).toMatchObject({
        provider: "razorpay",
        checkout: {
          orderId: `order_${tag}`,
          keyId: settings.keyId,
          amountMinor: 50000,
        },
      });
      // Coming back to the checkout uses the same order.
      expect((await start()).json().data.checkout.orderId).toBe(`order_${tag}`);
      expect(seen.filter((s) => s.url === "/v1/orders")).toHaveLength(1);

      const captured = {
        payment: {
          entity: {
            id: `pay_${tag}`,
            order_id: `order_${tag}`,
            amount: 50000,
            currency: "INR",
          },
        },
      };
      const paid = await webhook("payment.captured", captured, tag);
      expect(paid.json()).toEqual({
        received: true,
        status: "PAYMENT_SUCCESS",
      });
      expect(
        (await webhook("payment.captured", captured, tag)).json().status,
      ).toBe("IDEMPOTENT_IGNORE");
      expect(
        (
          await prisma.consultation.findUniqueOrThrow({
            where: { id: consultation.id },
          })
        ).status,
      ).toBe(ConsultationStatus.SCHEDULED);

      const asked = await app.inject({
        method: "POST",
        url: `/api/v1/admin/payments/${payment.id}/refund`,
        headers: { ...authHeader(admin), "idempotency-key": `rz-${tag}` },
        payload: { reason: "Doctor was unwell" },
      });
      data.trackIdempotencyKey(`rz-${tag}`);
      const refundId = asked.json().data.refund.id;
      expect(await refundsService.submit(refundId)).toBe("sent");
      expect(seen.at(-1)).toMatchObject({
        url: `/v1/payments/pay_${tag}/refund`,
      });
      const after = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      });
      expect(after).toMatchObject({
        status: PaymentStatus.REFUNDED,
        provider: "razorpay",
        transactionId: `pay_${tag}`,
      });
      const done = await webhook("refund.processed", {
        refund: {
          entity: {
            id: `rfnd_${tag}`,
            payment_id: `pay_${tag}`,
            amount: 50000,
            currency: "INR",
            notes: { refundId },
          },
        },
      });
      expect(done.json().status).toBe("IDEMPOTENT_IGNORE");
    });

    it("our own signature scheme does not pass, and an outage is a 503", async () => {
      const bad = await app.inject({
        method: "POST",
        url: "/api/v1/payments/webhook",
        headers: {
          "content-type": "application/json",
          "x-razorpay-signature": "0".repeat(64),
        },
        payload: "{}",
      });
      expect(bad.statusCode).toBe(401);

      const { doctor } = await data.createDoctor();
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { consultation, payment } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
      });
      const start = () =>
        app.inject({
          method: "POST",
          url: "/api/v1/payments/initiate",
          headers: authHeader(patient),
          payload: { consultationId: consultation.id },
        });
      reply = () => ({ status: 500, body: {} });
      const down = await start();
      expect(down.statusCode).toBe(503);
      expect(down.body).not.toContain("Razorpay");
      // Nothing is lost: the next try goes through, two at once get one order.
      let n = 0;
      const tag = uniqueTag();
      reply = () => ({ status: 200, body: { id: `order_${tag}_${++n}` } });
      const both = await Promise.all([start(), start()]);
      const orders = both.map((r) => r.json().data.checkout.orderId);
      expect(orders[0]).toBe(orders[1]);
      expect(
        (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } }))
          .providerReference,
      ).toBe(orders[0]);
    });
  });
});

const live =
  process.env.RAZORPAY_KEY_ID?.startsWith("rzp_test_") &&
  process.env.RAZORPAY_KEY_SECRET;

describe.skipIf(!live)(
  "Razorpay's real test mode (skipped unless RAZORPAY_KEY_ID/SECRET are set)",
  () => {
    it("creates an order, and refuses a refund of an unknown payment", async () => {
      const real = new RazorpayProvider({
        apiUrl: "https://api.razorpay.com/v1",
        keyId: process.env.RAZORPAY_KEY_ID!,
        keySecret: process.env.RAZORPAY_KEY_SECRET!,
        webhookSecret: "unused",
      });
      const made = await real.createOrder({
        paymentId: crypto.randomUUID(),
        consultationId: crypto.randomUUID(),
        amountMinor: 100,
        currency: "INR",
      });
      expect(made.orderId).toMatch(/^order_/);
      await expect(
        real.refund({
          refundId: crypto.randomUUID(),
          transactionId: "pay_00000000000000",
          amountMinor: 100,
          currency: "INR",
        }),
      ).rejects.toThrow(ProviderRejectedError);
    }, 30_000);
  },
);
