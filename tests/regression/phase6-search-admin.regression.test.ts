/**
 * Phase 6 regression tests: search, availability & admin.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { Prisma, SlotStatus } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  adminService,
  formatRevenue,
} from "../../src/modules/admin/admin.service.js";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

describe("Phase 6 — search, availability & admin", () => {
  let app: FastifyInstance;
  const data = new TestData();

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  it("QA-32c: availableDate=today does not match a doctor whose only slot today is already over", async () => {
    const specialty = `Past${uniqueTag()}`;
    const { doctor } = await data.createDoctor({ specialties: [specialty] });
    const now = new Date();
    const startOfTodayUtc = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
    );
    const pastStart = new Date(
      Math.max(startOfTodayUtc, now.getTime() - 60 * 60_000),
    );
    await prisma.availabilitySlot.create({
      data: {
        doctorId: doctor.id,
        startTime: pastStart,
        endTime: new Date(pastStart.getTime() + 15 * 60_000),
        status: SlotStatus.AVAILABLE,
      },
    });
    const today = now.toISOString().slice(0, 10);
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/search/doctors?specialty=${specialty}&availableDate=${today}&tz=UTC`,
    });
    expect(res.json().data).toHaveLength(0);
  });

  it("QA-32d: specialty search is case-insensitive", async () => {
    const specialty = `Ayurveda${uniqueTag()}`;
    await data.createDoctor({ specialties: [specialty] });
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/search/doctors?specialty=${specialty.toLowerCase()}`,
    });
    expect(res.json().data).toHaveLength(1);
  });

  it("QA-31b: bulk slots honour the doctor's timezone (09:00 IST = 03:30 UTC)", async () => {
    const { user, doctor } = await data.createDoctor();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/availability/bulk",
      headers: authHeader(user),
      payload: {
        date: "2030-01-15",
        startHour: 9,
        endHour: 10,
        slotDurationMinutes: 30,
        bufferMinutes: 0,
        timezone: "Asia/Kolkata",
      },
    });
    expect(res.statusCode).toBe(201);
    const first = await prisma.availabilitySlot.findFirstOrThrow({
      where: { doctorId: doctor.id },
      orderBy: { startTime: "asc" },
    });
    expect(first.startTime.toISOString()).toBe("2030-01-15T03:30:00.000Z");
  });

  it("QA-33: listing availability requires a doctorId or a date range", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/availability/",
    });
    expect(res.statusCode).toBe(400);
  });

  it("QA-34: verifying a doctor shows them in search immediately (no stale cache)", async () => {
    const specialty = `Cache${uniqueTag()}`;
    const url = `/api/v1/search/doctors?specialty=${specialty}`;
    expect((await app.inject({ method: "GET", url })).json().data).toHaveLength(
      0,
    );
    const { doctor } = await data.createDoctor({
      specialties: [specialty],
      verified: false,
    });
    const admin = await data.createAdmin();
    // Phase 9: the badge comes from approving the doctor's request.
    const request = await data.createSubmittedRequest(doctor);
    const verify = await app.inject({
      method: "POST",
      url: `/api/v1/admin/verification-requests/${request.id}/approve`,
      headers: authHeader(admin, { mfaVerified: true }),
      payload: {},
    });
    expect(verify.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url })).json().data).toHaveLength(
      1,
    );
    // ...and revoking it hides them again at once.
    const revoke = await app.inject({
      method: "POST",
      url: `/api/v1/admin/doctors/${doctor.id}/revoke-verification`,
      headers: authHeader(admin, { mfaVerified: true }),
      payload: { reason: "Registration lapsed with the council" },
    });
    expect(revoke.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url })).json().data).toHaveLength(
      0,
    );
  });

  it("QA-35: every validated environment variable is actually used by the application", async () => {
    const envFile = fs.readFileSync(
      path.resolve("src/config/environment.ts"),
      "utf8",
    );
    const keys = [...envFile.matchAll(/^\s{2}([A-Z][A-Z0-9_]+):/gm)].map(
      (m) => m[1]!,
    );
    const sources = collectSources(path.resolve("src")).filter(
      (f) => !f.endsWith("environment.ts"),
    );
    const corpus = sources.map((f) => fs.readFileSync(f, "utf8")).join("\n");
    // DATABASE_URL is consumed by Prisma itself (schema.prisma `env("DATABASE_URL")`).
    const consumedOutsideCode = new Set(["DATABASE_URL"]);
    const unused = keys.filter(
      (k) => !consumedOutsideCode.has(k) && !corpus.includes(`env.${k}`),
    );
    expect(unused).toEqual([]);
  });

  it("QA-42a: admins can list doctors waiting for verification", async () => {
    const admin = await data.createAdmin();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/doctors?verified=false",
      headers: authHeader(admin, { mfaVerified: true }),
    });
    expect(res.statusCode).toBe(200);
  });

  it("QA-42b: admin recentBookings include the doctor", async () => {
    const { doctor } = await data.createDoctor();
    const slot = await data.createSlot({ doctorId: doctor.id });
    await data.createBooking({
      patientId: (await data.createPatient()).id,
      doctor,
      slot,
    });
    const analytics = await adminService.getDashboardAnalytics();
    expect(analytics.recentBookings[0]).toHaveProperty("doctor");
  });

  it("QA-52: totalRevenue is always a string, even when there is no revenue", async () => {
    // An empty sum (no successful payment) is "0.00", never null.
    expect(formatRevenue(null)).toBe("0.00");
    expect(formatRevenue(new Prisma.Decimal("7234.5"))).toBe("7234.50");
    const analytics = await adminService.getDashboardAnalytics();
    expect(analytics.overview.totalRevenue).toMatch(/^\d+\.\d{2}$/);
  });

  it("QA-53: paging through doctors with identical sort keys never repeats or skips a doctor", async () => {
    const specialty = `Tie${uniqueTag()}`;
    for (let i = 0; i < 25; i++) {
      await data.createDoctor({
        specialties: [specialty],
        fee: 700,
        rating: 4.5,
        experienceYears: 10,
      });
    }
    const seen: string[] = [];
    for (let page = 1; page <= 5; page++) {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/search/doctors?specialty=${specialty}&sortBy=fee_asc&limit=5&page=${page}`,
      });
      seen.push(...(res.json().data as Array<{ id: string }>).map((d) => d.id));
    }
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });
});

function collectSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return collectSources(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}
