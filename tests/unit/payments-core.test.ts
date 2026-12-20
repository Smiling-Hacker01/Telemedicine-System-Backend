/**
 * Pure parts of Phase 4: webhook signatures and the payment state machine.
 */
import { describe, expect, it } from "vitest";
import { ConsultationStatus as C, PaymentStatus as P } from "@prisma/client";
import {
  parseSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../../src/modules/payments/webhook-signature.js";
import {
  canPaymentTransition,
  decideWebhookEffect,
  isKnownEvent,
  KNOWN_EVENTS,
  PAYMENT_TRANSITIONS,
} from "../../src/modules/payments/payment-state.js";

const SECRET = "s".repeat(40);
const T = 1_800_000_000;
const raw = Buffer.from('{"a": 1,  "b":[2]}');

const verify = (
  header: string | string[] | undefined,
  nowSec = T,
  body = raw,
) =>
  verifyWebhookSignature({
    raw: body,
    header,
    secret: SECRET,
    toleranceSec: 300,
    nowSec,
  });

describe("webhook signatures", () => {
  it("round-trips and binds the timestamp and the exact bytes", () => {
    const header = signWebhookPayload(raw, SECRET, T);
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verify(header)).toEqual({ ok: true, timestamp: T });
    expect(signWebhookPayload(raw.toString(), SECRET, T)).toBe(header);
    // Same JSON, different bytes: different signature.
    expect(verify(header, T, Buffer.from('{"a":1,"b":[2]}'))).toEqual({
      ok: false,
      reason: "mismatch",
    });
    // Moving the timestamp breaks it too.
    const moved = header.replace(`t=${T}`, `t=${T + 1}`);
    expect(verify(moved)).toEqual({ ok: false, reason: "mismatch" });
  });

  it("enforces the tolerance on both sides", () => {
    const header = signWebhookPayload(raw, SECRET, T);
    expect(verify(header, T + 300).ok).toBe(true);
    expect(verify(header, T - 300).ok).toBe(true);
    expect(verify(header, T + 301)).toEqual({ ok: false, reason: "stale" });
    expect(verify(header, T - 301)).toEqual({ ok: false, reason: "stale" });
  });

  it("classifies missing and malformed headers", () => {
    expect(verify(undefined)).toEqual({ ok: false, reason: "missing" });
    expect(verify("")).toEqual({ ok: false, reason: "missing" });
    expect(verify(["a", "b"])).toEqual({ ok: false, reason: "malformed" });
    for (const bad of [
      "deadbeef",
      `t=${T}`,
      `v1=${"a".repeat(64)}`,
      `t=abc,v1=${"a".repeat(64)}`,
      `t=${T},v1=${"A".repeat(64)}`,
      `t=${T},v1=${"a".repeat(63)}`,
      `t=${T},t=${T},v1=${"a".repeat(64)}`,
      `t=${T},=x,v1=${"a".repeat(64)}`,
    ]) {
      expect(verify(bad), bad).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("accepts any matching v1 and ignores unknown schemes", () => {
    const good = signWebhookPayload(raw, SECRET, T).split(",")[1];
    const other = signWebhookPayload(raw, "o".repeat(40), T).split(",")[1];
    expect(verify(`t=${T},${other},${good}`).ok).toBe(true);
    expect(verify(`t=${T},v0=zzz,${good}`).ok).toBe(true);
    expect(verify(`t=${T},${other}`)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(parseSignatureHeader(` t = ${T} , ${good} `)).toEqual({
      timestamp: T,
      signatures: [good!.slice(3)],
    });
  });
});

describe("payment state machine (QA-21)", () => {
  const allowed: Array<[P, P]> = [
    [P.INITIATED, P.PENDING],
    [P.INITIATED, P.SUCCESS],
    [P.INITIATED, P.FAILED],
    [P.PENDING, P.SUCCESS],
    [P.PENDING, P.FAILED],
    [P.FAILED, P.PENDING],
    [P.FAILED, P.SUCCESS],
    [P.SUCCESS, P.REFUND_PENDING],
    [P.REFUND_PENDING, P.REFUNDED],
  ];

  it("allows exactly the documented transitions", () => {
    for (const from of Object.values(P)) {
      for (const to of Object.values(P)) {
        const expected = allowed.some(([f, t]) => f === from && t === to);
        expect(canPaymentTransition(from, to), `${from} -> ${to}`).toBe(
          expected,
        );
      }
    }
    expect(PAYMENT_TRANSITIONS[P.REFUNDED]).toEqual([]);
  });

  it("knows its events", () => {
    for (const e of KNOWN_EVENTS) expect(isKnownEvent(e)).toBe(true);
    expect(isKnownEvent("payment.disputed")).toBe(false);
  });
});

describe("decideWebhookEffect", () => {
  const decide = (
    event: (typeof KNOWN_EVENTS)[number],
    payment: P,
    consultation: C = C.PENDING_PAYMENT,
    amountMatches = true,
  ) => decideWebhookEffect({ event, payment, consultation, amountMatches });

  it("payment.succeeded", () => {
    for (const p of [P.INITIATED, P.PENDING, P.FAILED]) {
      expect(decide("payment.succeeded", p)).toEqual({
        outcome: "PAYMENT_SUCCESS",
        paymentStatus: P.SUCCESS,
        scheduleConsultation: true,
      });
      expect(decide("payment.succeeded", p, C.CANCELLED)).toEqual({
        outcome: "REFUND_PENDING",
        paymentStatus: P.REFUND_PENDING,
      });
      expect(decide("payment.succeeded", p, C.SCHEDULED)).toEqual({
        outcome: "PAYMENT_SUCCESS",
        paymentStatus: P.SUCCESS,
      });
    }
    expect(decide("payment.succeeded", P.SUCCESS).outcome).toBe(
      "IDEMPOTENT_IGNORE",
    );
    expect(decide("payment.succeeded", P.REFUND_PENDING).outcome).toBe(
      "OUT_OF_ORDER",
    );
    expect(decide("payment.succeeded", P.REFUNDED).outcome).toBe(
      "OUT_OF_ORDER",
    );
  });

  it("a wrong amount fails the payment and never schedules (QA-05)", () => {
    expect(
      decide("payment.succeeded", P.PENDING, C.PENDING_PAYMENT, false),
    ).toEqual({
      outcome: "AMOUNT_MISMATCH",
      paymentStatus: P.FAILED,
    });
    expect(
      decide("payment.succeeded", P.FAILED, C.PENDING_PAYMENT, false),
    ).toEqual({
      outcome: "AMOUNT_MISMATCH",
      paymentStatus: undefined,
    });
    // An already-settled payment ignores it as out of order, not a mismatch.
    expect(
      decide("payment.succeeded", P.SUCCESS, C.SCHEDULED, false).outcome,
    ).toBe("IDEMPOTENT_IGNORE");
  });

  it("payment.failed", () => {
    for (const p of [P.INITIATED, P.PENDING]) {
      expect(decide("payment.failed", p)).toEqual({
        outcome: "PAYMENT_FAILED",
        paymentStatus: P.FAILED,
      });
    }
    expect(decide("payment.failed", P.FAILED).outcome).toBe(
      "IDEMPOTENT_IGNORE",
    );
    for (const p of [P.SUCCESS, P.REFUND_PENDING, P.REFUNDED]) {
      expect(decide("payment.failed", p).outcome).toBe("OUT_OF_ORDER");
    }
  });

  it("refund.processed (QA-41)", () => {
    expect(decide("refund.processed", P.REFUND_PENDING, C.CANCELLED)).toEqual({
      outcome: "REFUND_PROCESSED",
      paymentStatus: P.REFUNDED,
    });
    expect(
      decide("refund.processed", P.REFUND_PENDING, C.CANCELLED, false),
    ).toEqual({
      outcome: "AMOUNT_MISMATCH",
    });
    expect(decide("refund.processed", P.REFUNDED).outcome).toBe(
      "IDEMPOTENT_IGNORE",
    );
    for (const p of [P.INITIATED, P.PENDING, P.FAILED, P.SUCCESS]) {
      expect(decide("refund.processed", p).outcome).toBe("OUT_OF_ORDER");
    }
  });
});
