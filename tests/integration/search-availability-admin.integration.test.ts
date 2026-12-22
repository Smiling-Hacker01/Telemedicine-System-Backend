/**
 * Phase 6 integration suite: search (time zones, cache, Redis outages),
 * the availability list (scoping, paging, ranges) and the admin lists.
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
import {
  AuditOutcome,
  ConsultationStatus,
  SlotStatus,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { env } from "../../src/config/environment.js";
import { getRedisClient } from "../../src/config/redis.js";
import { SEARCH_VERSION_KEY } from "../../src/modules/search/search-cache.js";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

describe("Phase 6 — search, availability & admin (integration)", () => {
  let app: FastifyInstance;
  const data = new TestData();
  let admin: User;

  beforeAll(async () => {
    app = await buildTestApp();
    admin = await data.createAdmin();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  const adminGet = (url: string) =>
    app.inject({
      method: "GET",
      url,
      headers: authHeader(admin, { mfaVerified: true }),
    });

  /** An open slot at an exact instant. */
  const slotAt = (doctorId: string, startIso: string, minutes = 30) => {
    const startTime = new Date(startIso);
    return prisma.availabilitySlot.create({
      data: {
        doctorId,
        startTime,
        endTime: new Date(startTime.getTime() + minutes * 60_000),
        status: SlotStatus.AVAILABLE,
      },
    });
  };

  describe("search", () => {
    const search = async (query: string) => {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/search/doctors?${query}`,
      });
      expect(res.statusCode).toBe(200);
      return res.json().data as Array<{ id: string }>;
    };

    it("an availability day is a calendar day in tz (IST by default)", async () => {
      const specialty = `Tz${uniqueTag()}`;
      const { doctor } = await data.createDoctor({ specialties: [specialty] });
      // 19:00Z on the 15th is 00:30 IST on the 16th.
      await slotAt(doctor.id, "2030-01-15T19:00:00Z");
      const q = `specialty=${specialty}&availableDate=`;
      expect(await search(`${q}2030-01-15`)).toHaveLength(0);
      expect(await search(`${q}2030-01-16`)).toHaveLength(1);
      expect(await search(`${q}2030-01-15&tz=UTC`)).toHaveLength(1);
      expect(await search(`${q}2030-01-16&tz=UTC`)).toHaveLength(0);
    });

    it("only open slots count for availability", async () => {
      const specialty = `Open${uniqueTag()}`;
      const { doctor } = await data.createDoctor({ specialties: [specialty] });
      const slot = await slotAt(doctor.id, "2030-02-10T06:00:00Z");
      await prisma.availabilitySlot.update({
        where: { id: slot.id },
        data: { status: SlotStatus.CANCELLED },
      });
      expect(
        await search(`specialty=${specialty}&availableDate=2030-02-10`),
      ).toHaveLength(0);
    });

    it("rejects an unknown tz with 400", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/search/doctors?availableDate=2030-01-15&tz=Mars/Base",
      });
      expect(res.statusCode).toBe(400);
    });

    it("matches a specialty in any case and with surrounding spaces, as query too", async () => {
      const specialty = `Panchakarma${uniqueTag()}`;
      await data.createDoctor({ specialties: [specialty] });
      expect(await search(`specialty=${specialty.toUpperCase()}`)).toHaveLength(
        1,
      );
      expect(
        await search(`specialty=${encodeURIComponent(` ${specialty} `)}`),
      ).toHaveLength(1);
      expect(await search(`query=${specialty.toLowerCase()}`)).toHaveLength(1);
    });

    it("keeps the normalised column in step when specialties change", async () => {
      const before = `Before${uniqueTag()}`;
      const after = `After${uniqueTag()}`;
      const { doctor } = await data.createDoctor({ specialties: [before] });
      await prisma.doctor.update({
        where: { id: doctor.id },
        data: { specialties: [after] },
      });
      const row = await prisma.doctor.findUniqueOrThrow({
        where: { id: doctor.id },
      });
      expect(row.specialtiesNormalized).toEqual([after.toLowerCase()]);
    });

    it("a new slot shows up in availability search at once (cache invalidated)", async () => {
      const specialty = `Fresh${uniqueTag()}`;
      const { user, doctor } = await data.createDoctor({
        specialties: [specialty],
      });
      const q = `specialty=${specialty}&availableDate=2030-03-05&tz=UTC`;
      expect(await search(q)).toHaveLength(0);
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/availability/",
        headers: authHeader(user),
        payload: {
          startTime: "2030-03-05T10:00:00Z",
          endTime: "2030-03-05T10:30:00Z",
        },
      });
      expect(created.statusCode).toBe(201);
      const found = await search(q);
      expect(found.map((d) => d.id)).toEqual([doctor.id]);
    });

    it("a profile change is visible at once (cache invalidated)", async () => {
      const specialty = `Edit${uniqueTag()}`;
      const { user } = await data.createDoctor({ specialties: [specialty] });
      const q = `specialty=${specialty}`;
      expect(await search(q)).toHaveLength(1);
      const res = await app.inject({
        method: "PATCH",
        url: "/api/v1/doctors/me/profile",
        headers: authHeader(user),
        payload: { specialties: ["Something Else"] },
      });
      expect(res.statusCode).toBe(200);
      expect(await search(q)).toHaveLength(0);
    });

    it("still answers when Redis is down, from the database", async () => {
      const specialty = `NoRedis${uniqueTag()}`;
      await data.createDoctor({ specialties: [specialty] });
      const redis = getRedisClient();
      const down = () => Promise.reject(new Error("redis down"));
      vi.spyOn(redis, "get").mockImplementation(down as never);
      vi.spyOn(redis, "setex").mockImplementation(down as never);
      vi.spyOn(redis, "incr").mockImplementation(down as never);
      expect(await search(`specialty=${specialty}`)).toHaveLength(1);
    });

    it("stores its keys under REDIS_KEY_PREFIX", async () => {
      // A probe key of our own: the shared version key moves under parallel tests.
      const redis = getRedisClient();
      const probe = `search:probe:${uniqueTag()}`;
      await redis.set(probe, "1", "EX", 60);
      const raw = redis.duplicate({ keyPrefix: "" });
      try {
        expect(await raw.get(`${env.REDIS_KEY_PREFIX}${probe}`)).toBe("1");
        expect(await raw.get(probe)).toBeNull();
        // The version key the cache uses lives under the prefix too.
        await redis.incr(SEARCH_VERSION_KEY);
        expect(
          await raw.exists(`${env.REDIS_KEY_PREFIX}${SEARCH_VERSION_KEY}`),
        ).toBe(1);
      } finally {
        await redis.del(probe);
        raw.disconnect();
      }
    });
  });

  describe("availability list", () => {
    const list = (query: string) =>
      app.inject({ method: "GET", url: `/api/v1/availability?${query}` });

    it("pages a doctor's slots in start order without repeats", async () => {
      const { doctor } = await data.createDoctor();
      for (let i = 0; i < 5; i++) {
        await slotAt(doctor.id, `2030-04-0${i + 1}T05:00:00Z`);
      }
      const ids: string[] = [];
      for (let page = 1; page <= 3; page++) {
        const res = await list(`doctorId=${doctor.id}&limit=2&page=${page}`);
        expect(res.statusCode).toBe(200);
        expect(res.json().meta).toMatchObject({
          page,
          limit: 2,
          total: 5,
          totalPages: 3,
        });
        ids.push(...res.json().data.map((s: { id: string }) => s.id));
      }
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
    });

    it("needs a doctorId or both dates", async () => {
      expect((await list("")).statusCode).toBe(400);
      expect((await list("startDate=2030-01-01")).statusCode).toBe(400);
      expect(
        (await list("startDate=2030-01-01&endDate=2030-01-02")).statusCode,
      ).toBe(200);
    });

    it("caps a range without a doctorId at 31 days, but not a doctor's own", async () => {
      const { doctor } = await data.createDoctor();
      const wide = "startDate=2030-01-01&endDate=2030-03-01";
      const res = await list(wide);
      expect(res.statusCode).toBe(400);
      expect(res.json().errorCode).toBe("VALIDATION_ERROR");
      expect((await list(`${wide}&doctorId=${doctor.id}`)).statusCode).toBe(
        200,
      );
    });

    it("rejects a start after the end, including mixed date and date-time", async () => {
      const { doctor } = await data.createDoctor();
      const base = `doctorId=${doctor.id}`;
      expect(
        (await list(`${base}&startDate=2030-01-02&endDate=2030-01-01`))
          .statusCode,
      ).toBe(400);
      expect(
        (
          await list(
            `${base}&startDate=2030-01-15&endDate=2030-01-14T00:00:00Z`,
          )
        ).statusCode,
      ).toBe(400);
    });

    it("a date-only end includes that whole day in tz", async () => {
      const { doctor } = await data.createDoctor();
      // 23:30 IST on the 15th, and 00:30 IST on the 16th.
      const late = await slotAt(doctor.id, "2030-01-15T18:00:00Z");
      const next = await slotAt(doctor.id, "2030-01-15T19:00:00Z");
      const ids = async (q: string) =>
        (await list(`doctorId=${doctor.id}&${q}`))
          .json()
          .data.map((s: { id: string }) => s.id);
      const day = "startDate=2030-01-15&endDate=2030-01-15";
      expect(await ids(day)).toEqual([late.id]);
      expect(await ids(`${day}&tz=UTC`)).toEqual([late.id, next.id]);
    });

    it("hides slots of unverified doctors even with a date range", async () => {
      const { doctor } = await data.createDoctor({ verified: false });
      const hidden = await slotAt(doctor.id, "2030-05-02T05:00:00Z");
      const res = await list(
        "startDate=2030-05-01&endDate=2030-05-03&limit=500",
      );
      expect(res.statusCode).toBe(200);
      expect(res.json().data.map((s: { id: string }) => s.id)).not.toContain(
        hidden.id,
      );
    });
  });

  describe("admin lists", () => {
    it("are for admins only", async () => {
      const patient = await data.createPatient();
      const { user: doctorUser } = await data.createDoctor();
      for (const url of ["/api/v1/admin/doctors", "/api/v1/admin/bookings"]) {
        expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
        for (const user of [patient, doctorUser]) {
          const res = await app.inject({
            method: "GET",
            url,
            headers: authHeader(user),
          });
          expect(res.statusCode).toBe(403);
        }
      }
    });

    it("doctors: the verification queue holds only unverified doctors, oldest first", async () => {
      const name = `Queue${uniqueTag()}`;
      const { doctor: first } = await data.createDoctor({
        verified: false,
        firstName: name,
      });
      const { doctor: second } = await data.createDoctor({
        verified: false,
        firstName: name,
      });
      const { doctor: verified } = await data.createDoctor({ firstName: name });
      // Distinct creation times, so the expected order does not hang on ids.
      await prisma.doctor.update({
        where: { id: second.id },
        data: { createdAt: new Date(first.createdAt.getTime() + 1000) },
      });
      await prisma.doctor.update({
        where: { id: verified.id },
        data: { createdAt: new Date(first.createdAt.getTime() + 2000) },
      });

      const queue = await adminGet(
        `/api/v1/admin/doctors?verified=false&q=${name}`,
      );
      expect(queue.statusCode).toBe(200);
      expect(queue.json().data.map((d: { id: string }) => d.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect(queue.json().meta).toMatchObject({ total: 2, totalPages: 1 });

      const done = await adminGet(
        `/api/v1/admin/doctors?verified=true&q=${name}`,
      );
      expect(done.json().data.map((d: { id: string }) => d.id)).toEqual([
        verified.id,
      ]);

      const any = await adminGet(
        `/api/v1/admin/doctors?q=${name}&limit=1&page=3`,
      );
      expect(any.json().data.map((d: { id: string }) => d.id)).toEqual([
        verified.id,
      ]);
    });

    it("doctors: q matches licence, email and name, case-insensitively", async () => {
      const tag = uniqueTag();
      const { user, doctor } = await data.createDoctor({
        firstName: `Zara${tag}`,
      });
      for (const q of [
        doctor.licenseNumber.toLowerCase(),
        user.email.toUpperCase(),
        `zara${tag}`.toUpperCase(),
      ]) {
        const res = await adminGet(
          `/api/v1/admin/doctors?q=${encodeURIComponent(q)}`,
        );
        expect(res.statusCode).toBe(200);
        expect(res.json().data).toHaveLength(1);
        expect(res.json().data[0]).toMatchObject({
          id: doctor.id,
          email: user.email,
          licenseNumber: doctor.licenseNumber,
        });
      }
    });

    it("doctors: bounds the page size and rejects a non-boolean verified", async () => {
      expect(
        (await adminGet("/api/v1/admin/doctors?limit=101")).statusCode,
      ).toBe(400);
      expect(
        (await adminGet("/api/v1/admin/doctors?verified=maybe")).statusCode,
      ).toBe(400);
    });

    it("bookings: filter by doctor, status and time; newest first; no notes", async () => {
      const { doctor } = await data.createDoctor();
      const patient = await data.createPatient();
      const made = [];
      for (const [i, status] of [
        ConsultationStatus.SCHEDULED,
        ConsultationStatus.COMPLETED,
        ConsultationStatus.CANCELLED,
      ].entries()) {
        const slot = await slotAt(doctor.id, `2030-06-0${i + 1}T05:00:00Z`);
        made.push(
          await data.createBooking({
            patientId: patient.id,
            doctor,
            slot,
            status,
            notes: `secret-note-${i}`,
          }),
        );
      }
      const base = `/api/v1/admin/bookings?doctorId=${doctor.id}`;

      const all = await adminGet(base);
      expect(all.statusCode).toBe(200);
      expect(all.json().meta.total).toBe(3);
      expect(all.json().data.map((b: { id: string }) => b.id)).toEqual(
        made.map((m) => m.consultation.id).reverse(),
      );
      expect(all.body).not.toContain("secret-note");
      expect(all.json().data[0]).toHaveProperty("doctor.id", doctor.id);
      expect(all.json().data[0]).toHaveProperty("patient.id", patient.id);
      expect(all.json().data[0]).not.toHaveProperty("notes");

      const completed = await adminGet(`${base}&status=COMPLETED`);
      expect(completed.json().data).toHaveLength(1);
      expect(completed.json().data[0].id).toBe(made[1]!.consultation.id);

      const window = await adminGet(
        `${base}&from=2030-06-02T00:00:00Z&to=2030-06-03T00:00:00Z`,
      );
      expect(window.json().data.map((b: { id: string }) => b.id)).toEqual([
        made[1]!.consultation.id,
      ]);

      const byPatient = await adminGet(
        `/api/v1/admin/bookings?patientId=${patient.id}&limit=2`,
      );
      expect(byPatient.json().meta).toMatchObject({ total: 3, totalPages: 2 });
    });

    it("bookings: from after to is 400", async () => {
      const res = await adminGet(
        "/api/v1/admin/bookings?from=2030-02-01T00:00:00Z&to=2030-01-01T00:00:00Z",
      );
      expect(res.statusCode).toBe(400);
    });

    it("audit logs: filter by outcome and time", async () => {
      const failures = await adminGet(
        "/api/v1/admin/audit-logs?outcome=FAILURE&limit=100",
      );
      expect(failures.statusCode).toBe(200);
      expect(
        failures
          .json()
          .data.every(
            (l: { outcome: string }) => l.outcome === AuditOutcome.FAILURE,
          ),
      ).toBe(true);

      const future = await adminGet(
        "/api/v1/admin/audit-logs?from=2099-01-01T00:00:00Z",
      );
      expect(future.json().data).toEqual([]);
      expect(future.json().meta.total).toBe(0);

      const reversed = await adminGet(
        "/api/v1/admin/audit-logs?from=2030-02-01T00:00:00Z&to=2030-01-01T00:00:00Z",
      );
      expect(reversed.statusCode).toBe(400);
    });

    it("analytics: recent bookings carry the doctor; revenue is a 2-dp string", async () => {
      const res = await adminGet("/api/v1/admin/analytics");
      expect(res.statusCode).toBe(200);
      expect(res.json().data.overview.totalRevenue).toMatch(/^\d+\.\d{2}$/);
      for (const b of res.json().data.recentBookings) {
        expect(b).toHaveProperty("doctor.id");
        expect(b).not.toHaveProperty("notes");
      }
    });
  });
});
