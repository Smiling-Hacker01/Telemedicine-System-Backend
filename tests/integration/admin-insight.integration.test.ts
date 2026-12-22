/**
 * Phase 13: admin insight — bookings and revenue over time (time zones,
 * daylight saving, empty buckets), a doctor's earnings over time, and the
 * audit log as a streamed CSV (filters, escaping, 100k rows in bounded
 * memory).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  AuditOutcome,
  ConsultationStatus,
  DisputeStatus,
  LedgerEntryType,
  PaymentStatus,
  RefundCause,
  RefundStatus,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  auditCsv,
  EXPORT_BATCH,
} from "../../src/modules/admin/insight.service.js";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

describe("Phase 13 — admin insight", () => {
  let app: FastifyInstance;
  let admin: User;
  const data = new TestData();
  const tag = uniqueTag();

  beforeAll(async () => {
    app = await buildTestApp();
    admin = await data.createAdmin();
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({
      where: { action: { startsWith: `INSIGHT_${tag}` } },
    });
    await data.cleanup();
    await app.close();
  });

  const get = (url: string, as: User = admin) =>
    app.inject({ method: "GET", url, headers: authHeader(as) });

  /**
   * A paid booking whose times are moved into a quiet stretch of the future
   * (2031), where no other test writes, so the series show only these.
   */
  async function paidAt(
    when: string,
    opts: { amount?: number; status?: ConsultationStatus } = {},
  ) {
    const { doctor, user: doctorUser } = await data.createDoctor({
      fee: opts.amount ?? 500,
    });
    const patient = await data.createPatient();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const b = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      status: opts.status ?? ConsultationStatus.COMPLETED,
      paymentStatus: PaymentStatus.SUCCESS,
      transactionId: `txn_${uniqueTag()}`,
    });
    await prisma.consultation.update({
      where: { id: b.consultation.id },
      data: { createdAt: new Date(when) },
    });
    await prisma.payment.update({
      where: { id: b.payment.id },
      data: { paidAt: new Date(when) },
    });
    return { ...b, doctor, doctorUser };
  }

  describe("revenue and bookings over time", () => {
    beforeAll(async () => {
      // 2031-03-01 is a Saturday; 2031-03-03 a Monday.
      // 20:00 UTC on the 1st is 01:30 on the 2nd in India.
      await paidAt("2031-03-01T20:00:00Z", { amount: 1000 });
      const refunded = await paidAt("2031-03-04T06:00:00Z", { amount: 800 });
      await prisma.refund.create({
        data: {
          paymentId: refunded.payment.id,
          amount: 300,
          cause: RefundCause.ADMIN,
          reason: "Partial",
          status: RefundStatus.PROCESSED,
          settledAt: new Date("2031-03-05T06:00:00Z"),
        },
      });
      // A refund still pending is not money returned yet.
      await prisma.refund.create({
        data: {
          paymentId: refunded.payment.id,
          amount: 100,
          cause: RefundCause.ADMIN,
          reason: "Pending",
          status: RefundStatus.PENDING,
        },
      });
      // A refund the provider refused is settled too, but returned nothing.
      await prisma.refund.create({
        data: {
          paymentId: refunded.payment.id,
          amount: 50,
          cause: RefundCause.ADMIN,
          reason: "Refused",
          status: RefundStatus.FAILED,
          failureReason: "Declined",
          settledAt: new Date("2031-03-05T07:00:00Z"),
        },
      });
      await prisma.dispute.create({
        data: {
          paymentId: refunded.payment.id,
          amount: 200,
          reason: "Chargeback",
          status: DisputeStatus.LOST,
          resolvedAt: new Date("2031-03-06T06:00:00Z"),
        },
      });
      // A dispute that was won kept the money.
      await prisma.dispute.create({
        data: {
          paymentId: refunded.payment.id,
          amount: 70,
          reason: "Chargeback",
          status: DisputeStatus.WON,
          resolvedAt: new Date("2031-03-06T07:00:00Z"),
        },
      });
      await paidAt("2031-03-04T07:00:00Z", {
        amount: 600,
        status: ConsultationStatus.CANCELLED,
      });
    });

    const series = async (q: string, as: User = admin) => {
      const res = await get(`/api/v1/admin/analytics/timeseries?${q}`, as);
      return res;
    };

    it("fills every day, with zeros where nothing happened, in the time zone asked for", async () => {
      const res = await series(
        "from=2031-03-01&to=2031-03-07&interval=day&timeZone=Asia/Kolkata",
      );
      expect(res.statusCode).toBe(200);
      const s = res.json().data.series;
      expect(s).toMatchObject({
        from: "2031-03-01",
        to: "2031-03-07",
        interval: "day",
        timeZone: "Asia/Kolkata",
        currency: "INR",
      });
      expect(s.buckets.map((b: { start: string }) => b.start)).toEqual([
        "2031-03-01",
        "2031-03-02",
        "2031-03-03",
        "2031-03-04",
        "2031-03-05",
        "2031-03-06",
        "2031-03-07",
      ]);
      const by = Object.fromEntries(
        s.buckets.map((b: { start: string }) => [b.start, b]),
      );
      expect(by["2031-03-01"]).toMatchObject({ bookings: 0, gross: "0.00" });
      expect(by["2031-03-02"]).toMatchObject({
        bookings: 1,
        completed: 1,
        payments: 1,
        gross: "1000.00",
        netRevenue: "1000.00",
      });
      expect(by["2031-03-04"]).toMatchObject({
        bookings: 2,
        completed: 1,
        cancelled: 1,
        payments: 2,
        gross: "1400.00",
      });
      expect(by["2031-03-05"]).toMatchObject({
        refunded: "300.00",
        netRevenue: "-300.00",
      });
      expect(by["2031-03-06"]).toMatchObject({
        disputesLost: "200.00",
        netRevenue: "-200.00",
      });
      expect(s.totals).toEqual({
        bookings: 3,
        completed: 2,
        cancelled: 1,
        payments: 3,
        gross: "2400.00",
        refunded: "300.00",
        disputesLost: "200.00",
        netRevenue: "1900.00",
      });
    });

    it("the same instant falls on another day in UTC", async () => {
      const s = (
        await series("from=2031-03-01&to=2031-03-02&interval=day&timeZone=UTC")
      ).json().data.series;
      expect(s.buckets).toEqual([
        expect.objectContaining({ start: "2031-03-01", gross: "1000.00" }),
        expect.objectContaining({ start: "2031-03-02", gross: "0.00" }),
      ]);
    });

    it("weeks start on Monday and months on the 1st; a partial bucket counts only days in range", async () => {
      const weeks = (
        await series("from=2031-03-01&to=2031-03-14&interval=week&timeZone=UTC")
      ).json().data.series;
      expect(weeks.buckets.map((b: { start: string }) => b.start)).toEqual([
        "2031-02-24",
        "2031-03-03",
        "2031-03-10",
      ]);
      expect(weeks.buckets[0].gross).toBe("1000.00");
      expect(weeks.buckets[1].gross).toBe("1400.00");

      const months = (
        await series(
          "from=2031-01-15&to=2031-03-02&interval=month&timeZone=Asia/Kolkata",
        )
      ).json().data.series;
      expect(months.buckets.map((b: { start: string }) => b.start)).toEqual([
        "2031-01-01",
        "2031-02-01",
        "2031-03-01",
      ]);
      // Only 1-2 March of March is in range: the 1000 paid on the 2nd (IST).
      expect(months.buckets[2].gross).toBe("1000.00");
    });

    it("a day across a daylight-saving change is still one bucket from local midnight", async () => {
      // New York moves to EDT on 2031-03-09.
      await paidAt("2031-03-09T04:30:00Z", { amount: 111 }); // 23:30 EST on the 8th
      await paidAt("2031-03-10T03:30:00Z", { amount: 222 }); // 23:30 EDT on the 9th
      const s = (
        await series(
          "from=2031-03-08&to=2031-03-10&interval=day&timeZone=America/New_York",
        )
      ).json().data.series;
      expect(
        s.buckets.map((b: { start: string; gross: string }) => [
          b.start,
          b.gross,
        ]),
      ).toEqual([
        ["2031-03-08", "111.00"],
        ["2031-03-09", "222.00"],
        ["2031-03-10", "0.00"],
      ]);
    });

    it.each([
      ["from after to", "from=2031-03-02&to=2031-03-01"],
      ["more than 366 days", "from=2030-01-01&to=2031-01-02&interval=day"],
      ["more than 262 weeks", "from=2026-01-01&to=2031-12-31&interval=week"],
      ["more than 120 months", "from=2020-01-01&to=2031-01-01&interval=month"],
      ["an unknown zone", "from=2031-03-01&to=2031-03-02&timeZone=Mars/Base"],
      ["an unknown interval", "from=2031-03-01&to=2031-03-02&interval=hour"],
      ["an impossible date", "from=2031-02-30&to=2031-03-02"],
      ["no from", "to=2031-03-02"],
    ])("refuses %s (400)", async (_what, q) => {
      expect((await series(q)).statusCode).toBe(400);
    });

    it("366 days is allowed; the default zone and interval apply", async () => {
      const s = (await series("from=2031-01-01&to=2032-01-01")).json().data
        .series;
      expect(s.buckets).toHaveLength(366);
      expect(s).toMatchObject({ interval: "day", timeZone: "Asia/Kolkata" });
    });

    it("is for MFA-verified admins only", async () => {
      const patient = await data.createPatient();
      expect(
        (await series("from=2031-03-01&to=2031-03-02", patient)).statusCode,
      ).toBe(403);
      const noMfa = await app.inject({
        method: "GET",
        url: "/api/v1/admin/analytics/timeseries?from=2031-03-01&to=2031-03-02",
        headers: authHeader(admin, { mfaVerified: false }),
      });
      expect(noMfa.statusCode).toBe(403);
    });
  });

  describe("a doctor's earnings over time", () => {
    it("shows the doctor's own share per bucket, reversals apart, zero-filled", async () => {
      const b = await paidAt("2031-05-05T06:00:00Z");
      // A second consultation of the same doctor: one earning each.
      const second = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor: b.doctor,
        slot: await data.createSlot({ doctorId: b.doctor.id }),
        status: ConsultationStatus.COMPLETED,
        paymentStatus: PaymentStatus.SUCCESS,
        transactionId: `txn_${uniqueTag()}`,
      });
      const entry = (
        type: LedgerEntryType,
        net: number,
        at: string,
        of: { consultation: { id: string }; payment: { id: string } } = b,
      ) =>
        prisma.doctorLedgerEntry.create({
          data: {
            doctorId: b.doctor.id,
            consultationId: of.consultation.id,
            paymentId: of.payment.id,
            type,
            grossAmount: net * 1.25,
            feePercent: 20,
            platformFee: net * 0.25,
            netAmount: net,
            createdAt: new Date(at),
          },
        });
      await entry(LedgerEntryType.EARNING, 400, "2031-05-05T06:00:00Z");
      await entry(LedgerEntryType.EARNING, 400, "2031-05-06T06:00:00Z", second);
      await entry(LedgerEntryType.REVERSAL, -160, "2031-05-12T06:00:00Z");

      const res = await get(
        "/api/v1/doctors/me/earnings/timeseries?from=2031-05-01&to=2031-05-18&interval=week&timeZone=UTC",
        b.doctorUser,
      );
      expect(res.statusCode).toBe(200);
      const s = res.json().data.series;
      expect(s.buckets).toEqual([
        {
          start: "2031-04-28",
          consultations: 0,
          earned: "0.00",
          reversed: "0.00",
          net: "0.00",
        },
        {
          start: "2031-05-05",
          consultations: 2,
          earned: "800.00",
          reversed: "0.00",
          net: "800.00",
        },
        {
          start: "2031-05-12",
          consultations: 0,
          earned: "0.00",
          reversed: "160.00",
          net: "-160.00",
        },
      ]);
      expect(s.totals).toEqual({
        consultations: 2,
        earned: "800.00",
        reversed: "160.00",
        net: "640.00",
      });

      // Another doctor sees only their own (none here).
      const other = await data.createDoctor();
      const theirs = await get(
        "/api/v1/doctors/me/earnings/timeseries?from=2031-05-01&to=2031-05-18&interval=week&timeZone=UTC",
        other.user,
      );
      expect(theirs.json().data.series.totals.net).toBe("0.00");
      const patient = await data.createPatient();
      expect(
        (
          await get(
            "/api/v1/doctors/me/earnings/timeseries?from=2031-05-01&to=2031-05-18",
            patient,
          )
        ).statusCode,
      ).toBe(403);
    });
  });

  describe("the audit log as CSV", () => {
    const iso = (s: string) => encodeURIComponent(new Date(s).toISOString());
    const exportUrl = (from: string, to: string, extra = "") =>
      `/api/v1/admin/audit-logs/export?from=${iso(from)}&to=${iso(to)}${extra}`;

    /** Parses RFC 4180 CSV (quoted fields may hold commas and line breaks). */
    function parseCsv(text: string): string[][] {
      const rows: string[][] = [];
      let row: string[] = [];
      let field = "";
      let quoted = false;
      for (let i = 0; i < text.length; i++) {
        const c = text[i]!;
        if (quoted) {
          if (c === '"' && text[i + 1] === '"') {
            field += '"';
            i++;
          } else if (c === '"') quoted = false;
          else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ",") {
          row.push(field);
          field = "";
        } else if (c === "\r" && text[i + 1] === "\n") {
          row.push(field);
          rows.push(row);
          row = [];
          field = "";
          i++;
        } else field += c;
      }
      return rows;
    }

    it("filters, escapes for spreadsheets, names the file and is itself audited", async () => {
      const action = `INSIGHT_${tag}_CSV`;
      const base = new Date("2031-07-01T00:00:00Z").getTime();
      await prisma.auditLog.createMany({
        data: [
          {
            action,
            resourceType: "Test",
            outcome: AuditOutcome.SUCCESS,
            actorId: admin.id,
            userAgent: '=HYPERLINK("http://evil")',
            metadata: { note: 'a "quoted", comma\nand newline' },
            timestamp: new Date(base + 1000),
          },
          {
            action,
            resourceType: "Test",
            outcome: AuditOutcome.FAILURE,
            userAgent: "-2+3",
            timestamp: new Date(base + 2000),
          },
          {
            action,
            resourceType: "Test",
            outcome: AuditOutcome.SUCCESS,
            // Outside the range: `to` is exclusive.
            timestamp: new Date(base + 3000),
          },
        ],
      });
      const url = exportUrl(
        "2031-07-01T00:00:00Z",
        "2031-07-01T00:00:03Z",
        `&action=${action}`,
      );
      const res = await get(url);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
      expect(res.headers["content-disposition"]).toBe(
        'attachment; filename="audit-log_2031-07-01_2031-07-01.csv"',
      );
      expect(res.headers["cache-control"]).toBe("no-store");
      const rows = parseCsv(res.body);
      expect(rows[0]).toEqual([
        "timestamp",
        "id",
        "action",
        "outcome",
        "actorId",
        "actorRole",
        "resourceType",
        "resourceId",
        "ipAddress",
        "userAgent",
        "correlationId",
        "metadata",
      ]);
      expect(rows).toHaveLength(3);
      expect(rows[1]![0]).toBe("2031-07-01T00:00:01.000Z");
      expect(rows[1]![4]).toBe(admin.id);
      // A formula is made inert; JSON keeps its quotes, commas and newline.
      expect(rows[1]![9]).toBe(`'=HYPERLINK("http://evil")`);
      expect(JSON.parse(rows[1]![11]!)).toEqual({
        note: 'a "quoted", comma\nand newline',
      });
      expect(rows[2]![9]).toBe("'-2+3");
      expect(rows[2]![11]).toBe("");

      const failures = parseCsv((await get(`${url}&outcome=FAILURE`)).body);
      expect(failures).toHaveLength(2);
      expect(failures[1]![3]).toBe("FAILURE");
      const byActor = parseCsv((await get(`${url}&actorId=${admin.id}`)).body);
      expect(byActor.slice(1).map((r) => r[4])).toEqual([admin.id]);

      const audited = await prisma.auditLog.findFirst({
        where: { action: "ADMIN_AUDIT_LOG_EXPORTED", actorId: admin.id },
        orderBy: { timestamp: "desc" },
      });
      expect(audited?.metadata).toMatchObject({
        action,
        actorId: admin.id,
        from: "2031-07-01T00:00:00.000Z",
      });
    });

    it.each([
      ["to before from", "2031-07-02T00:00:00Z", "2031-07-01T00:00:00Z"],
      ["an empty range", "2031-07-01T00:00:00Z", "2031-07-01T00:00:00Z"],
      ["more than 366 days", "2030-01-01T00:00:00Z", "2031-01-03T00:00:00Z"],
    ])("refuses %s (400)", async (_what, from, to) => {
      expect((await get(exportUrl(from, to))).statusCode).toBe(400);
    });

    it("needs from and to, and an MFA-verified admin", async () => {
      expect((await get("/api/v1/admin/audit-logs/export")).statusCode).toBe(
        400,
      );
      expect(
        (await get("/api/v1/admin/audit-logs/export?from=2031-07-01"))
          .statusCode,
      ).toBe(400);
      const doctor = await data.createDoctor();
      const url = exportUrl("2031-07-01T00:00:00Z", "2031-07-02T00:00:00Z");
      expect((await get(url, doctor.user)).statusCode).toBe(403);
      const noMfa = await app.inject({
        method: "GET",
        url,
        headers: authHeader(admin, { mfaVerified: false }),
      });
      expect(noMfa.statusCode).toBe(403);
    });

    it("a last page that is not full ends the export without another query", async () => {
      const action = `INSIGHT_${tag}_PARTIAL`;
      await prisma.$executeRaw`
          INSERT INTO audit_logs (id, action, "resourceType", outcome, "timestamp")
          SELECT gen_random_uuid(), ${action}, 'Bulk', 'SUCCESS',
                 '2033-01-01T00:00:00Z'::timestamptz + i * interval '1 millisecond'
          FROM generate_series(1, 1500) AS i`;
      const pages: number[] = [];
      let lines = 0;
      for await (const chunk of auditCsv(
        {
          from: "2033-01-01T00:00:00.000Z",
          to: "2033-01-02T00:00:00.000Z",
          action,
        },
        { onBatch: (n) => pages.push(n) },
      )) {
        lines += chunk.split("\r\n").length - 1;
      }
      expect(lines).toBe(1501);
      expect(pages).toEqual([EXPORT_BATCH, 1500 - EXPORT_BATCH]);
    });

    it("streams 100,000 rows in pages, none repeated or skipped, while sharing timestamps", async () => {
      const action = `INSIGHT_${tag}_BULK`;
      const total = 100_000;
      // Five rows share each microsecond, and 1000 microseconds share a
      // millisecond: paging must use the full precision and the id.
      await prisma.$executeRaw`
          INSERT INTO audit_logs (id, action, "resourceType", outcome, "timestamp", metadata)
          SELECT gen_random_uuid(), ${action}, 'Bulk', 'SUCCESS',
                 '2032-01-01T00:00:00Z'::timestamptz + (i / 5) * interval '1 microsecond',
                 jsonb_build_object('i', i)
          FROM generate_series(1, ${total}::int) AS i`;

      // Straight from the generator: never more than a page at a time.
      const pages: number[] = [];
      let lines = 0;
      for await (const chunk of auditCsv(
        {
          from: "2032-01-01T00:00:00.000Z",
          to: "2032-01-02T00:00:00.000Z",
          action,
        },
        { onBatch: (n) => pages.push(n) },
      )) {
        lines += chunk.split("\r\n").length - 1;
      }
      expect(lines).toBe(total + 1);
      expect(Math.max(...pages)).toBe(EXPORT_BATCH);
      expect(pages).toHaveLength(total / EXPORT_BATCH + 1); // the last is empty

      // Over HTTP on a real socket: the first bytes arrive long before the
      // last page is read, so the reply is streamed, not built up.
      const queries = vi.spyOn(prisma, "$queryRaw");
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      try {
        const res = await fetch(
          `${address}${exportUrl("2032-01-01T00:00:00Z", "2032-01-02T00:00:00Z", `&action=${action}`)}`,
          { headers: authHeader(admin) },
        );
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let pagesAtFirstChunk = -1;
        let rest = "";
        const ids = new Set<string>();
        let previous = "";
        let ordered = true;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (pagesAtFirstChunk < 0)
            pagesAtFirstChunk = queries.mock.calls.length;
          rest += decoder.decode(value, { stream: true });
          const parts = rest.split("\r\n");
          rest = parts.pop()!;
          for (const line of parts) {
            if (line.startsWith("timestamp,")) continue;
            const [ts, id] = line.split(",");
            ids.add(id!);
            // Oldest first (ISO times compare as text).
            if (ts! < previous) ordered = false;
            previous = ts!;
          }
        }
        expect(rest).toBe("");
        expect(ids.size).toBe(total);
        expect(ordered).toBe(true);
        expect(pagesAtFirstChunk).toBeLessThan(25);
        expect(queries.mock.calls.length).toBeGreaterThanOrEqual(
          total / EXPORT_BATCH,
        );
      } finally {
        queries.mockRestore();
        await app.close();
        app = await buildTestApp();
      }
    }, 120_000);
  });
});
