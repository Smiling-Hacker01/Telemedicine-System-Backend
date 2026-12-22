/**
 * Phase 12: invoices (gap-free numbers, one per payment, PDF in storage) and
 * what doctors earn and are paid.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  PaymentStatus,
  type Doctor,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { env } from "../../src/config/environment.js";
import { peekJobQueue } from "../../src/infrastructure/jobs/job-queue.js";
import {
  getObjectStorage,
  type ObjectStorage,
} from "../../src/infrastructure/storage/object-storage.js";
import {
  InvoicesService,
  invoicesService,
} from "../../src/modules/payments/invoices.service.js";
import {
  SWEEP_GRACE_MS,
  sweepPayments,
} from "../../src/modules/payments/payments-sweep.js";
import {
  authHeader,
  buildTestApp,
  RecordingJobQueue,
  signedWebhook,
  TestData,
  uniqueTag,
} from "../helpers/index.js";
import { extractText } from "../helpers/pdf.js";
import { ledgerService } from "../../src/modules/payments/ledger.service.js";
import { lockPayment } from "../../src/modules/payments/locked-payment.js";

describe("Phase 12 — invoices, earnings and payouts", () => {
  let app: FastifyInstance;
  let admin: User;
  const data = new TestData();
  /** A financial year of this run's own, so its numbers are known. */
  const year = 3000 + Math.floor(Math.random() * 6000);
  const fy = `${year}-${String((year + 1) % 100).padStart(2, "0")}`;
  const then = new Date(Date.UTC(year, 5, 1));

  beforeAll(async () => {
    await getObjectStorage().ensureBucket();
    app = await buildTestApp();
    admin = await data.createAdmin();
    await prisma.invoiceCounter.deleteMany({ where: { financialYear: fy } });
  });

  afterAll(async () => {
    await data.cleanup();
    await prisma.invoiceCounter.deleteMany({ where: { financialYear: fy } });
    await app.close();
  });

  async function booking(
    opts: {
      status?: ConsultationStatus;
      paymentStatus?: PaymentStatus;
      by?: { user: User; doctor: Doctor };
    } = {},
  ) {
    const { user: doctorUser, doctor } =
      opts.by ??
      (await (async () => {
        const c = await data.createDoctor({ fee: 500 });
        return c;
      })());
    const patient = await data.createPatient();
    const slot = await data.createSlot({
      doctorId: doctor.id,
      startsInMinutes: 60 + Math.floor(Math.random() * 1e6),
    });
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

  const get = (url: string, as: User) =>
    app.inject({
      method: "GET",
      url: `/api/v1${url}`,
      headers: authHeader(as),
    });
  const send = async (
    event: string,
    consultationId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const signed = signedWebhook({
      event,
      data: {
        consultationId,
        transactionId: `x_${uniqueTag()}`,
        amount: 500,
        currency: "INR",
        ...extra,
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/webhook",
      ...signed,
    });
    return res.json().status as string;
  };

  describe("invoices", () => {
    it("a payment queues one; the worker makes it; patient and admin download it", async () => {
      const b = await booking({
        status: ConsultationStatus.PENDING_PAYMENT,
        paymentStatus: PaymentStatus.PENDING,
      });
      await prisma.payment.update({
        where: { id: b.payment.id },
        data: { transactionId: null },
      });
      const url = `/payments/consultation/${b.consultation.id}/invoice`;
      expect((await get(url, b.patient)).statusCode).toBe(404);
      expect(await send("payment.succeeded", b.consultation.id)).toBe(
        "PAYMENT_SUCCESS",
      );
      expect(
        (peekJobQueue() as RecordingJobQueue).jobs.filter(
          (j) => j.id === `invoice.${b.payment.id}`,
        ),
      ).toMatchObject([{ payload: { paymentId: b.payment.id } }]);
      const early = await get(url, b.patient);
      expect(early.statusCode).toBe(409);
      expect(early.json().errorCode).toBe("INVOICE_NOT_READY");

      const invoice = (await invoicesService.issue(b.payment.id))!;
      expect(invoice.number).toMatch(/^INV\/\d{4}-\d{2}\/\d{6}$/);
      expect(await invoicesService.issue(b.payment.id)).toEqual(invoice);

      for (const as of [b.patient, admin]) {
        const res = await get(url, as);
        expect(res.statusCode).toBe(200);
        expect(res.headers["cache-control"]).toContain("no-store");
        const { invoice: dto } = res.json().data;
        expect(dto).toMatchObject({
          number: invoice.number,
          totalAmount: "500.00",
          taxableAmount: "500.00",
          gstAmount: "0.00",
        });
        const file = await fetch(dto.download.url);
        expect(file.headers.get("content-type")).toBe("application/pdf");
        const { text } = await extractText(
          Buffer.from(await file.arrayBuffer()),
        );
        for (const s of [
          invoice.number,
          "INR 500.00",
          "Exempt",
          b.consultation.bookingReference,
          invoice.patientName,
          invoice.doctorName,
          env.INVOICE_SELLER_NAME,
        ]) {
          expect(text, s).toContain(s);
        }
      }
      expect(
        await prisma.auditLog.count({
          where: { resourceId: invoice.id, action: "INVOICE_VIEWED" },
        }),
      ).toBe(2);
      // Not for the doctor, nor another patient.
      const stranger = await data.createPatient();
      for (const as of [b.doctorUser, stranger]) {
        expect((await get(url, as)).statusCode).toBe(403);
      }
      const mine = await get("/payments/my", b.patient);
      expect(mine.json().data[0].invoiceNumber).toBe(invoice.number);
    });

    it("numbers have no gaps, whatever fails and however many run at once", async () => {
      const bookings = [];
      for (let i = 0; i < 12; i++) bookings.push(await booking());
      const cancelled = await booking({
        status: ConsultationStatus.CANCELLED,
        paymentStatus: PaymentStatus.REFUND_PENDING,
      });
      const broken = new InvoicesService(
        () =>
          ({
            put: () => Promise.reject(new Error("storage down")),
          }) as unknown as ObjectStorage,
      );
      // Each twice at the same time; some first attempts lose their storage.
      const results = await Promise.allSettled([
        ...bookings.map((b, i) =>
          (i % 3 === 0 ? broken : invoicesService).issue(b.payment.id, then),
        ),
        ...bookings.map((b) => invoicesService.issue(b.payment.id, then)),
        invoicesService.issue(cancelled.payment.id, then),
        invoicesService.issue(`00000000-0000-4000-8000-${uniqueTag()}`, then),
      ]);
      expect(results.slice(12).map((r) => r.status)).toEqual(
        Array(14).fill("fulfilled"),
      );
      const invoices = await prisma.invoice.findMany({
        where: { financialYear: fy },
        orderBy: { sequence: "asc" },
      });
      expect(invoices.map((i) => i.sequence)).toEqual(
        Array.from({ length: 12 }, (_, i) => i + 1),
      );
      expect(invoices[11]!.number).toBe(`INV/${fy}/000012`);
      expect(new Set(invoices.map((i) => i.paymentId)).size).toBe(12);
      for (const i of invoices) {
        expect(await getObjectStorage().head(i.objectKey!)).not.toBeNull();
      }
    }, 60_000);

    it("two workers at once: one PDF is kept, the other deleted", async () => {
      const b = await booking();
      const real = getObjectStorage();
      const puts: string[] = [];
      const deletes: string[] = [];
      let release!: () => void;
      const bothPut = new Promise<void>((r) => (release = r));
      const storage: ObjectStorage = Object.assign(Object.create(real), {
        put: async (key: string, body: Buffer, type: string) => {
          puts.push(key);
          await real.put(key, body, type);
          if (puts.length === 2) release();
          await bothPut;
        },
        delete: async (key: string) => {
          deletes.push(key);
          await real.delete(key);
        },
      });
      const racing = new InvoicesService(() => storage);
      const [x, y] = await Promise.all([
        racing.issue(b.payment.id),
        racing.issue(b.payment.id),
      ]);
      expect(x!.objectKey).toBe(y!.objectKey);
      expect(puts).toHaveLength(2);
      expect(deletes).toEqual(puts.filter((k) => k !== x!.objectKey));
      expect(await real.head(deletes[0]!)).toBeNull();
    });

    it("the sweep makes the ones whose job was lost", async () => {
      const b = await booking();
      const only = { onlyPaymentIds: [b.payment.id] };
      expect(await sweepPayments(new Date(), only)).toMatchObject({
        invoices: 0,
      });
      const at = new Date(Date.now() + SWEEP_GRACE_MS + 1000);
      expect(await sweepPayments(at, only)).toMatchObject({ invoices: 1 });
      expect(await sweepPayments(at, only)).toMatchObject({ invoices: 0 });
      expect(
        await prisma.invoice.count({ where: { paymentId: b.payment.id } }),
      ).toBe(1);
    });

    it("storage that can't sign a link is a 503", async () => {
      const b = await booking();
      await invoicesService.issue(b.payment.id);
      const broken = new InvoicesService(
        () =>
          ({
            presignDownload: () => Promise.reject(new Error("no")),
          }) as unknown as ObjectStorage,
      );
      await expect(
        broken.getForConsultation(b.consultation.id, {
          userId: b.patient.id,
          role: b.patient.role,
        }),
      ).rejects.toMatchObject({ statusCode: 503 });
    });
  });

  describe("earnings and payouts", () => {
    const complete = (b: Awaited<ReturnType<typeof booking>>, status: string) =>
      app.inject({
        method: "PATCH",
        url: `/api/v1/consultations/${b.consultation.id}/status`,
        headers: authHeader(b.doctorUser),
        payload: { status },
      });
    const summary = async (as: User) =>
      (await get("/doctors/me/earnings/summary", as)).json().data.earnings;
    const pay = (payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/api/v1/admin/payouts",
        headers: authHeader(admin),
        payload,
      });

    it("completing earns once; a refund takes its part back, also after the payout", async () => {
      const by = await data.createDoctor({ fee: 500 });
      const b = await booking({ by, status: ConsultationStatus.IN_PROGRESS });
      expect(await summary(by.user)).toMatchObject({
        pending: "0.00",
        settled: "0.00",
        platformFeePercent: "20.00",
      });
      const done = await complete(b, "COMPLETED");
      expect(done.statusCode).toBe(200);
      // Paid twice reported: earned once.
      await send("payment.succeeded", b.consultation.id);
      expect(await summary(by.user)).toMatchObject({ pending: "400.00" });

      // A transfer must be exactly what is owed, with a reference of its own.
      const reference = `NEFT-${uniqueTag()}`;
      const body = { doctorId: by.doctor.id, amount: 400, reference };
      const wrong = await pay({ ...body, amount: 399.99 });
      expect(wrong.statusCode).toBe(409);
      expect(wrong.json()).toMatchObject({ errorCode: "PAYOUT_MISMATCH" });
      expect(wrong.body).toContain("400.00");
      const both = await Promise.all([pay(body), pay(body)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      const ok = both.find((r) => r.statusCode === 201)!;
      expect(ok.json().data.payout).toMatchObject({
        amount: "400.00",
        entryCount: 1,
        reference,
      });
      expect(await summary(by.user)).toMatchObject({
        pending: "0.00",
        settled: "400.00",
        total: "400.00",
      });

      const refund = await app.inject({
        method: "POST",
        url: `/api/v1/admin/payments/${b.payment.id}/refund`,
        headers: {
          ...authHeader(admin),
          "idempotency-key": `r-${uniqueTag()}`,
        },
        payload: { amount: 100, reason: "Call kept dropping" },
      });
      expect(await summary(by.user)).toMatchObject({ pending: "0.00" });
      await send("refund.processed", b.consultation.id, {
        refundId: refund.json().data.refund.id,
        amount: 100,
      });
      expect(await summary(by.user)).toMatchObject({
        pending: "-80.00",
        settled: "400.00",
        total: "320.00",
      });
      // Nothing to transfer while the doctor owes us.
      expect(
        (await pay({ ...body, amount: 80, reference: "X-1234" })).statusCode,
      ).toBe(409);

      const pending = await get("/doctors/me/earnings?status=PENDING", by.user);
      expect(pending.json().data).toMatchObject([
        {
          type: "REVERSAL",
          grossAmount: "-100.00",
          platformFee: "-20.00",
          netAmount: "-80.00",
          status: "PENDING",
          payout: null,
          bookingReference: b.consultation.bookingReference,
        },
      ]);
      const settled = await get("/doctors/me/earnings?status=SETTLED", by.user);
      expect(settled.json().data).toMatchObject([
        { type: "EARNING", status: "SETTLED", payout: { reference } },
      ]);
      expect((await get("/doctors/me/earnings", by.user)).json().meta).toEqual(
        expect.objectContaining({ total: 2 }),
      );
      expect((await get("/doctors/me/payouts", by.user)).json().data).toEqual([
        expect.objectContaining({ reference }),
      ]);

      // Another doctor sees none of it.
      const other = await data.createDoctor();
      expect(
        (await get("/doctors/me/earnings", other.user)).json().data,
      ).toEqual([]);
      expect(
        (await get("/doctors/me/payouts", other.user)).json().data,
      ).toEqual([]);
    });

    it("returning everything in parts ends at exactly zero", async () => {
      const by = await data.createDoctor({ fee: 33.33 });
      const b = await booking({ by, status: ConsultationStatus.IN_PROGRESS });
      await complete(b, "COMPLETED");
      expect((await summary(by.user)).pending).toBe("26.66");
      for (const amount of [11.11, 11.11, 11.11]) {
        await send("dispute.updated", b.consultation.id, {
          disputeId: `disp_${uniqueTag()}`,
          status: "LOST",
          amount,
          reason: "Chargeback",
        });
      }
      expect((await summary(by.user)).total).toBe("0.00");
      const balances = await get("/admin/payouts/balances?limit=100", admin);
      expect(
        balances
          .json()
          .data.some((x: { doctorId: string }) => x.doctorId === by.doctor.id),
      ).toBe(false);
    });

    it("a no-show earns, a cancellation does not, an unpaid visit earns when paid", async () => {
      const by = await data.createDoctor({ fee: 500 });
      const missed = await booking({ by });
      // A no-show is possible once the start has passed.
      const past = new Date(Date.now() - 30 * 60_000);
      await prisma.consultation.update({
        where: { id: missed.consultation.id },
        data: {
          scheduledStartTime: past,
          scheduledEndTime: new Date(past.getTime() + 1800_000),
        },
      });
      const noShow = await complete(missed, "NO_SHOW");
      expect(noShow.statusCode).toBe(200);
      expect((await summary(by.user)).pending).toBe("400.00");

      const cancelled = await booking({ by });
      const gone = await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${cancelled.consultation.id}/cancel`,
        headers: authHeader(cancelled.patient),
        payload: { cancellationReason: "Can't make it" },
      });
      expect(gone.statusCode).toBe(200);
      expect((await summary(by.user)).pending).toBe("400.00");

      // Confirmed by an administrator and paid before the visit: nothing yet.
      const ahead = await booking({ by, paymentStatus: PaymentStatus.PENDING });
      expect(await send("payment.succeeded", ahead.consultation.id)).toBe(
        "PAYMENT_SUCCESS",
      );
      expect((await summary(by.user)).pending).toBe("400.00");
      // Earning is safe to ask for twice.
      await prisma.$transaction(async (tx) => {
        const locked = (await lockPayment(tx, missed.payment.id))!;
        expect(await ledgerService.accrue(tx, locked)).toBe(false);
      });

      // Confirmed by an administrator, paid only after the visit.
      const late = await booking({
        by,
        status: ConsultationStatus.IN_PROGRESS,
        paymentStatus: PaymentStatus.PENDING,
      });
      expect((await complete(late, "COMPLETED")).statusCode).toBe(200);
      expect((await summary(by.user)).pending).toBe("400.00");
      expect(await send("payment.succeeded", late.consultation.id)).toBe(
        "PAYMENT_SUCCESS",
      );
      expect((await summary(by.user)).pending).toBe("800.00");

      const balances = await get("/admin/payouts/balances?limit=100", admin);
      expect(balances.json().data).toContainEqual(
        expect.objectContaining({
          doctorId: by.doctor.id,
          owed: "800.00",
          entryCount: 2,
        }),
      );
    });

    it("payouts: a used reference and an unknown doctor are refused; lists filter", async () => {
      const a = await data.createDoctor({ fee: 500 });
      const b = await data.createDoctor({ fee: 500 });
      const reference = `UTR-${uniqueTag()}`;
      for (const by of [a, b]) {
        await complete(
          await booking({ by, status: ConsultationStatus.IN_PROGRESS }),
          "COMPLETED",
        );
      }
      const amount = 400;
      expect(
        (await pay({ doctorId: a.doctor.id, amount, reference })).statusCode,
      ).toBe(201);
      const reused = await pay({ doctorId: b.doctor.id, amount, reference });
      expect(reused.statusCode).toBe(409);
      expect(reused.json().detail).toContain("reference");
      // Refused means nothing was settled.
      expect((await summary(b.user)).pending).toBe("400.00");
      expect(
        (
          await pay({
            doctorId: `00000000-0000-4000-8000-${uniqueTag()}`,
            amount,
            reference: "UTR-none",
          })
        ).statusCode,
      ).toBe(404);
      const list = await get(`/admin/payouts?doctorId=${a.doctor.id}`, admin);
      expect(list.json().data).toMatchObject([{ reference }]);
    });

    it("only a doctor has earnings, and only with a profile", async () => {
      const patient = await data.createPatient();
      const bare = await data.createUser({ role: "DOCTOR" });
      for (const url of [
        "/doctors/me/earnings",
        "/doctors/me/earnings/summary",
        "/doctors/me/payouts",
      ]) {
        expect((await get(url, patient)).statusCode, url).toBe(403);
        expect((await get(url, bare)).statusCode, url).toBeGreaterThanOrEqual(
          400,
        );
      }
    });

    it("administrators list payments by patient, doctor, status and time", async () => {
      const b = await booking();
      const total = async (q: string) =>
        (await get(`/admin/payments?${q}`, admin)).json().meta.total;
      expect(await total(`patientId=${b.patient.id}`)).toBe(1);
      expect(await total(`doctorId=${b.doctor.id}&status=SUCCESS`)).toBe(1);
      expect(await total(`doctorId=${b.doctor.id}&status=FAILED`)).toBe(0);
      const past = "2020-01-01T00:00:00Z";
      expect(await total(`patientId=${b.patient.id}&from=${past}`)).toBe(1);
      expect(await total(`patientId=${b.patient.id}&to=${past}`)).toBe(0);
      const backwards = await get(
        `/admin/payments?from=2026-02-01T00:00:00Z&to=${past}`,
        admin,
      );
      expect(backwards.statusCode).toBe(400);
      expect((await get("/admin/payments", b.patient)).statusCode).toBe(403);
    });

    it("revenue leaves out what went back", async () => {
      const b = await booking();
      await send("dispute.updated", b.consultation.id, {
        disputeId: `disp_${uniqueTag()}`,
        status: "LOST",
        amount: 123.45,
        reason: "Chargeback",
      });
      // Other test files take payments too: compare while nothing moves.
      const net = async () => {
        const [row] = await prisma.$queryRaw<Array<{ net: string }>>`
          SELECT (SUM(amount - "refundedAmount"))::text AS net
          FROM payments WHERE status = 'SUCCESS'`;
        return row!.net;
      };
      await vi.waitFor(
        async () => {
          const before = await net();
          const res = await get("/admin/analytics", admin);
          expect(await net()).toBe(before);
          expect(res.json().data.overview.totalRevenue).toBe(before);
        },
        { timeout: 10_000, interval: 50 },
      );
    });
  });
});
