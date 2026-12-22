/**
 * Pure parts of Phase 12: where a payment's money is, tax and invoice numbers,
 * the Razorpay and mock webhook formats, the printed prescription and the
 * settings.
 */
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ConsultationStatus as C,
  DisputeStatus as D,
  PaymentStatus as P,
  Prisma,
  RefundStatus as R,
} from "@prisma/client";
import { refinedEnvironmentSchema } from "../../src/config/environment.js";
import { MockPaymentProvider } from "../../src/infrastructure/payments/mock-provider.js";
import { RazorpayProvider } from "../../src/infrastructure/payments/razorpay-provider.js";
import { renderPdf } from "../../src/infrastructure/pdf/pdf-renderer.js";
import {
  fundsOf,
  paidStatus,
  percentOf,
  splitGst,
  toMinor,
} from "../../src/modules/payments/funds.js";
import {
  financialYearOf,
  fullName,
  invoiceNumber,
} from "../../src/modules/payments/invoices.service.js";
import {
  ageOn,
  prescriptionDocument,
} from "../../src/modules/prescriptions/prescription-pdf.js";
import {
  signatureDigest,
  signPrescription,
  verifyPrescriptionSignature,
} from "../../src/modules/prescriptions/prescription-signature.js";
import { verificationPage } from "../../src/modules/prescriptions/verification-page.js";
import { extractText, readQr } from "../helpers/pdf.js";

const d = (v: number | string) => new Prisma.Decimal(v);

describe("where a payment's money is", () => {
  const funds = (over: {
    returned?: number;
    refunds?: Array<[number, R]>;
    disputes?: Array<[number, D]>;
  }) =>
    fundsOf({
      amount: d(500),
      refundedAmount: d(over.returned ?? 0),
      refunds: (over.refunds ?? []).map(([a, status]) => ({
        amount: d(a),
        status,
      })),
      disputes: (over.disputes ?? []).map(([a, status]) => ({
        amount: d(a),
        status,
      })),
    });
  const available = (over: Parameters<typeof funds>[0]) =>
    funds(over).available.toFixed(2);

  it("holds back what is returned, on its way back or under dispute", () => {
    expect(available({})).toBe("500.00");
    expect(available({ returned: 100, refunds: [[100, R.PROCESSED]] })).toBe(
      "400.00",
    );
    expect(available({ refunds: [[150.5, R.PENDING]] })).toBe("349.50");
    expect(available({ refunds: [[150, R.FAILED]] })).toBe("500.00");
    expect(
      available({
        disputes: [
          [100, D.OPEN],
          [50, D.UNDER_REVIEW],
        ],
      }),
    ).toBe("350.00");
    // Decided ones hold nothing (a lost one is in `returned`).
    expect(
      available({
        disputes: [
          [100, D.WON],
          [100, D.CLOSED],
          [100, D.LOST],
        ],
      }),
    ).toBe("500.00");
    // A bank may dispute money already on its way back: never below zero.
    expect(
      available({ refunds: [[500, R.PENDING]], disputes: [[500, D.OPEN]] }),
    ).toBe("0.00");
  });

  it("derives the status of a paid payment", () => {
    const status = (over: Parameters<typeof funds>[0], c: C = C.SCHEDULED) =>
      paidStatus(funds(over), c);
    expect(status({})).toBe(P.SUCCESS);
    expect(status({ returned: 100 })).toBe(P.SUCCESS);
    expect(status({ refunds: [[499.99, R.PENDING]] })).toBe(P.SUCCESS);
    expect(status({ refunds: [[500, R.PENDING]] })).toBe(P.REFUND_PENDING);
    expect(status({ returned: 100, refunds: [[400, R.PENDING]] })).toBe(
      P.REFUND_PENDING,
    );
    expect(status({ returned: 500 })).toBe(P.REFUNDED);
    // A cancelled booking owes the money until all of it went back.
    expect(status({}, C.CANCELLED)).toBe(P.REFUND_PENDING);
    expect(status({ refunds: [[500, R.FAILED]] }, C.CANCELLED)).toBe(
      P.REFUND_PENDING,
    );
    expect(status({ returned: 500 }, C.CANCELLED)).toBe(P.REFUNDED);
  });

  it("rounds fees half up and counts paise exactly", () => {
    expect(percentOf(d("500"), d(20)).toFixed(2)).toBe("100.00");
    expect(percentOf(d("0.05"), d(50)).toFixed(2)).toBe("0.03");
    expect(percentOf(d("333.33"), d("12.5")).toFixed(2)).toBe("41.67");
    // 1.1 * 100 is 110.00000000000001 in floating point.
    expect(toMinor(d("1.10"))).toBe(110);
    expect(toMinor(d("99999999.99"))).toBe(9999999999);
  });

  it("splits an inclusive price into taxable value and GST that add up", () => {
    const split = (total: string, rate: number) => {
      const s = splitGst(d(total), d(rate));
      expect(s.taxable.plus(s.gst).equals(d(total))).toBe(true);
      return [s.taxable.toFixed(2), s.gst.toFixed(2)];
    };
    expect(split("500", 0)).toEqual(["500.00", "0.00"]);
    expect(split("118", 18)).toEqual(["100.00", "18.00"]);
    expect(split("500", 18)).toEqual(["423.73", "76.27"]);
    expect(split("0.01", 18)).toEqual(["0.01", "0.00"]);
  });
});

describe("invoice numbers", () => {
  it("follow the Indian financial year, on Indian time", () => {
    expect(financialYearOf(new Date("2026-12-21T00:00:00Z"))).toBe("2026-27");
    expect(financialYearOf(new Date("2027-01-01T00:00:00Z"))).toBe("2026-27");
    // Midnight in India is 18:30 UTC the day before.
    expect(financialYearOf(new Date("2027-03-31T18:29:59Z"))).toBe("2026-27");
    expect(financialYearOf(new Date("2027-03-31T18:30:00Z"))).toBe("2027-28");
    expect(financialYearOf(new Date("2099-06-01T00:00:00Z"))).toBe("2099-00");
    expect(invoiceNumber("2026-27", 123)).toBe("INV/2026-27/000123");
    expect(invoiceNumber("2026-27", 1234567)).toBe("INV/2026-27/1234567");
  });

  it("names fall back when there is no profile", () => {
    expect(fullName({ firstName: "Asha", lastName: "Rao" }, "Patient")).toBe(
      "Asha Rao",
    );
    expect(fullName({ firstName: "", lastName: "" }, "Patient")).toBe(
      "Patient",
    );
    expect(fullName(null, "Doctor")).toBe("Doctor");
  });
});

describe("Razorpay webhooks", () => {
  const provider = new RazorpayProvider({
    apiUrl: "http://localhost:1",
    keyId: "rzp_test_x",
    keySecret: "secret",
    webhookSecret: "hook-secret",
  });
  const raw = Buffer.from('{"event":"x"}');
  const signature = crypto
    .createHmac("sha256", "hook-secret")
    .update(raw)
    .digest("hex");
  const parse = (
    event: string,
    payload: Record<string, unknown>,
    headers: Record<string, string> = { "x-razorpay-event-id": "ev_1" },
  ) => provider.parseWebhook({ event, payload }, raw, headers);

  it("checks the signature over the raw bytes", () => {
    const verify = (header?: string | string[], body = raw) =>
      provider.verifyWebhook(body, { "x-razorpay-signature": header });
    expect(verify(signature)).toEqual({ ok: true });
    expect(verify(signature, Buffer.from('{"event": "x"}'))).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verify()).toEqual({ ok: false, reason: "missing" });
    expect(verify("")).toEqual({ ok: false, reason: "missing" });
    for (const bad of [signature.toUpperCase(), "abc", [signature]]) {
      expect(verify(bad)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("reads a captured and a failed payment", () => {
    const entity = {
      id: "pay_1",
      order_id: "order_1",
      amount: 50050,
      currency: "INR",
      error_description: "Card declined",
      email: "left@out.example",
    };
    expect(parse("payment.captured", { payment: { entity } })).toEqual({
      type: "payment.succeeded",
      eventId: "ev_1",
      name: "payment.captured",
      target: { orderId: "order_1", transactionId: "pay_1" },
      transactionId: "pay_1",
      amount: "500.50",
      currency: "INR",
    });
    expect(parse("payment.failed", { payment: { entity } })).toMatchObject({
      type: "payment.failed",
      failureReason: "Card declined",
    });
    expect(() => parse("payment.captured", {})).toThrow();
    expect(() =>
      parse("payment.captured", {
        payment: { entity: { ...entity, amount: 1.5 } },
      }),
    ).toThrow();
  });

  it("reads refunds, with our own id only when it is one", () => {
    const id = crypto.randomUUID();
    const refund = (notes: unknown, event = "refund.processed") =>
      parse(event, {
        refund: {
          entity: {
            id: "rfnd_1",
            payment_id: "pay_1",
            amount: 100,
            currency: "INR",
            notes,
          },
        },
      });
    expect(refund({ refundId: id })).toMatchObject({
      type: "refund.processed",
      target: { transactionId: "pay_1" },
      providerRefundId: "rfnd_1",
      refundId: id,
      amount: "1.00",
    });
    for (const none of [[], null, undefined, {}, { refundId: "nonsense" }]) {
      expect(refund(none)).toMatchObject({ refundId: undefined });
    }
    expect(refund([], "refund.failed")).toMatchObject({
      type: "refund.failed",
    });
  });

  it("reads disputes", () => {
    const dispute = (event: string, over = {}) =>
      parse(event, {
        dispute: {
          entity: {
            id: "disp_1",
            payment_id: "pay_1",
            amount: 50000,
            currency: "INR",
            reason_code: "chargeback",
            respond_by: 1_800_000_000,
            ...over,
          },
        },
      });
    expect(dispute("payment.dispute.created")).toMatchObject({
      type: "dispute.updated",
      providerDisputeId: "disp_1",
      status: "OPEN",
      reason: "chargeback",
      respondBy: new Date(1_800_000_000_000),
    });
    for (const [event, status] of [
      ["action_required", "OPEN"],
      ["under_review", "UNDER_REVIEW"],
      ["won", "WON"],
      ["lost", "LOST"],
      ["closed", "CLOSED"],
    ]) {
      expect(dispute(`payment.dispute.${event}`)).toMatchObject({ status });
    }
    expect(
      dispute("payment.dispute.lost", { reason_code: null, respond_by: null }),
    ).toMatchObject({ reason: "Not given", respondBy: undefined });
  });

  it("acknowledges anything else, and needs an id for every event", () => {
    expect(parse("order.paid", {})).toEqual({
      type: "unhandled",
      eventId: "ev_1",
      name: "order.paid",
    });
    // A name that is also on Object.prototype is not a dispute.
    expect(parse("constructor", {}).type).toBe("unhandled");
    const derived = `sha256_${crypto.createHash("sha256").update(raw).digest("hex")}`;
    expect(parse("order.paid", {}, {}).eventId).toBe(derived);
    expect(
      parse("order.paid", {}, { "x-razorpay-event-id": "has space" }).eventId,
    ).toBe(derived);
  });
});

describe("the mock provider", () => {
  it("makes stable orders and leaves refunds pending", async () => {
    const mock = new MockPaymentProvider();
    const input = {
      paymentId: crypto.randomUUID(),
      consultationId: crypto.randomUUID(),
      amountMinor: 50000,
      currency: "INR",
    };
    const order = await mock.createOrder(input);
    expect(order).toEqual(await mock.createOrder(input));
    expect(order).toMatchObject({ keyId: null, amountMinor: 50000 });
    expect(mock.checkout(order.orderId, input)).toEqual(order);
    const refund = {
      refundId: crypto.randomUUID(),
      transactionId: "t",
      amountMinor: 1,
      currency: "INR",
    };
    expect(await mock.refund(refund)).toEqual({
      providerRefundId: `mock_rfnd_${refund.refundId.replace(/-/g, "")}`,
      status: "pending",
    });
    expect(await mock.refundStatus()).toBe("pending");
  });
});

describe("prescriptions on paper", () => {
  const signed = {
    doctorId: "d",
    licenseNumber: "L-1",
    consultationId: "c",
    patientId: "p",
    diagnosis: "Fever",
    medications: [],
    advice: null,
    version: 1,
  };

  it("a signature holds for its version and licence only", () => {
    const s = signPrescription(signed);
    expect(verifyPrescriptionSignature(signed, s)).toBe(true);
    expect(verifyPrescriptionSignature({ ...signed, version: 2 }, s)).toBe(
      false,
    );
    expect(
      verifyPrescriptionSignature({ ...signed, licenseNumber: "L-2" }, s),
    ).toBe(false);
    expect(signatureDigest(s.signature)).toMatch(/^[0-9a-f]{64}$/);
    expect(signatureDigest(s.signature)).not.toBe(s.signature);
  });

  it("counts whole years", () => {
    const age = (birth: string, at: string) =>
      ageOn(new Date(birth), new Date(at));
    expect(age("1990-06-15", "2026-06-14T23:59:59Z")).toBe(35);
    expect(age("1990-06-15", "2026-06-15T00:00:00Z")).toBe(36);
    expect(age("1990-06-15", "2026-05-20")).toBe(35);
    expect(age("1990-06-15", "2026-07-01")).toBe(36);
    expect(age("2024-02-29", "2025-02-28")).toBe(0);
  });

  const document = (over: { superseded?: boolean; many?: number } = {}) =>
    prescriptionDocument({
      prescription: {
        id: "11111111-1111-4111-8111-111111111111",
        consultationId: "c",
        doctorId: "d",
        doctorName: "Dr. Asha Rao",
        patientId: "p",
        diagnosis: "Agnimandya",
        medications: Array.from({ length: over.many ?? 1 }, (_, i) => ({
          name: `Triphala ${i}`,
          dosage: "5 g",
          frequency: "At night",
          durationDays: i === 0 ? 1 : 7,
          ...(i === 0 ? { instructions: "With warm water" } : {}),
        })),
        advice: over.many ? null : "Rest",
        version: 2,
        supersedesId: null,
        amendmentReason: "Secret reason",
        signatureVersion: 2,
        signatureValid: true,
        createdAt: new Date("2026-12-21T06:30:00Z"),
      },
      doctorName: "Dr. Asha Rao",
      licenseNumber: "L-1",
      bookingReference: "AMR-1",
      patient: over.many
        ? null
        : {
            firstName: "Ravi",
            lastName: "Kumar",
            dateOfBirth: new Date("1990-12-22"),
            gender: "MALE",
          },
      superseded: over.superseded ?? false,
      digest: "ab".repeat(32),
    });
  const url = `http://localhost:3000/api/v1/prescriptions/verify/11111111-1111-4111-8111-111111111111/${"ab".repeat(32)}`;

  it("prints what a pharmacist needs and a code a scanner can read", async () => {
    const pdf = await renderPdf(document());
    const { text } = await extractText(pdf);
    for (const s of [
      "Dr. Asha Rao",
      "L-1",
      "AMR-1",
      "Ravi Kumar",
      "35 years",
      "Male",
      "Agnimandya",
      "Triphala 0: 5 g, At night, for 1 day. With warm water",
      "Rest",
      "Version: 2",
    ]) {
      expect(text, s).toContain(s);
    }
    // Between doctor and patient, not for the pharmacy.
    expect(text).not.toContain("Secret reason");
    expect(text).not.toContain("REPLACED");
    expect(await readQr(pdf)).toBe(url);
  });

  it("marks a replaced version, and moves the code to a new page if it must", async () => {
    // Every length in this range ends somewhere else on the page.
    for (let many = 14; many <= 26; many += 3) {
      const pdf = await renderPdf(document({ superseded: true, many }));
      expect(await readQr(pdf), `${many} medicines`).toBe(url);
      if (many !== 14) continue;
      const { text } = await extractText(pdf);
      expect(text).toContain("REPLACED");
      expect(text).toContain("Patient: Not given");
      expect(text).not.toContain("Age");
    }
  });

  it("the page for scanners escapes names and never shows a patient", () => {
    const page = verificationPage({
      valid: true,
      doctorName: `<b>"O'Neil" & Co</b>`,
      issuedAt: new Date("2026-12-21T06:30:00Z"),
      version: 1,
      inForce: true,
    });
    expect(page).toContain(
      "&lt;b&gt;&quot;O&#39;Neil&quot; &amp; Co&lt;/b&gt;",
    );
    expect(page).not.toContain("<b>");
    expect(page).toContain("Valid prescription");
    expect(
      verificationPage({
        valid: true,
        doctorName: "A",
        issuedAt: new Date(),
        version: 1,
        inForce: false,
      }),
    ).toContain("Replaced prescription");
    expect(verificationPage({ valid: false })).toContain(
      "Not a valid prescription",
    );
  });
});

describe("Phase 12 settings", () => {
  const issues = (over: Record<string, string>) => {
    const r = refinedEnvironmentSchema.safeParse({ ...process.env, ...over });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };
  const razorpay = {
    PAYMENT_PROVIDER: "razorpay",
    RAZORPAY_KEY_ID: "rzp_test_12345678",
    RAZORPAY_KEY_SECRET: "k".repeat(24),
    RAZORPAY_WEBHOOK_SECRET: "w".repeat(24),
  };

  it("Razorpay needs all its keys, and different ones", () => {
    expect(issues(razorpay)).toEqual([]);
    for (const key of [
      "RAZORPAY_KEY_ID",
      "RAZORPAY_KEY_SECRET",
      "RAZORPAY_WEBHOOK_SECRET",
    ]) {
      const { [key as "RAZORPAY_KEY_ID"]: _, ...rest } = razorpay;
      expect(issues(rest), key).toEqual([key]);
    }
    expect(
      issues({ ...razorpay, RAZORPAY_WEBHOOK_SECRET: "k".repeat(24) }).length,
    ).toBeGreaterThan(0);
  });

  it("GST needs a GSTIN; percentages stay between 0 and 100", () => {
    expect(issues({ INVOICE_GST_PERCENT: "18" })).toEqual(["INVOICE_GSTIN"]);
    expect(
      issues({ INVOICE_GST_PERCENT: "18", INVOICE_GSTIN: "29ABCDE1234F1Z5" }),
    ).toEqual([]);
    expect(issues({ INVOICE_GSTIN: "nonsense" })).toEqual(["INVOICE_GSTIN"]);
    expect(issues({ PLATFORM_FEE_PERCENT: "101" })).toEqual([
      "PLATFORM_FEE_PERCENT",
    ]);
    expect(issues({ PLATFORM_FEE_PERCENT: "-1" })).toEqual([
      "PLATFORM_FEE_PERCENT",
    ]);
  });

  it("codes on paper must lead to https in production", () => {
    expect(
      issues({
        NODE_ENV: "production",
        APP_PUBLIC_URL: "https://app.example",
        API_PUBLIC_URL: "http://api.example",
      }),
    ).toEqual(["API_PUBLIC_URL"]);
  });
});
