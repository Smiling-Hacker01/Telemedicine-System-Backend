/**
 * Phase 1 edge cases from the remediation plan that need the full HTTP stack.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ConsultationStatus } from "@prisma/client";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

describe("Validation edge cases", () => {
  let app: FastifyInstance;
  const data = new TestData();

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  describe("QA-27 path parameters", () => {
    it("accepts an upper-case UUID", async () => {
      const { doctor } = await data.createDoctor();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${doctor.id.toUpperCase()}`,
      });
      expect(res.statusCode).not.toBe(400);
      expect(res.statusCode).toBeLessThan(500);
    });

    it("returns 404 for a well-formed UUID that does not exist", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/doctors/3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().errorCode).toBe("NOT_FOUND");
    });

    it("treats an empty id segment as an invalid id (400), not a server error", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/consultations/",
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().errors[0]).toMatchObject({
        location: "params",
        path: "id",
      });
    });
  });

  describe("QA-28 booking status filter", () => {
    it("rejects a lower-case status", async () => {
      const patient = await data.createPatient();
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings?status=scheduled",
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(400);
    });

    it("filters by each valid status", async () => {
      const patient = await data.createPatient();
      const { doctor } = await data.createDoctor();
      const statuses = [
        ConsultationStatus.SCHEDULED,
        ConsultationStatus.COMPLETED,
        ConsultationStatus.CANCELLED,
      ];
      for (const [i, status] of statuses.entries()) {
        const slot = await data.createSlot({
          doctorId: doctor.id,
          startsInMinutes: 120 + i * 60,
        });
        await data.createBooking({
          patientId: patient.id,
          doctor,
          slot,
          status,
        });
      }
      for (const status of Object.values(ConsultationStatus)) {
        const res = await app.inject({
          method: "GET",
          url: `/api/v1/bookings/my-bookings?status=${status}`,
          headers: authHeader(patient),
        });
        expect(res.statusCode).toBe(200);
        const items = res.json().data as Array<{ status: string }>;
        expect(items.every((c) => c.status === status)).toBe(true);
        expect(items).toHaveLength(statuses.includes(status as never) ? 1 : 0);
      }
    });
  });

  describe("QA-29 phone numbers", () => {
    const register = (phone?: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/auth/register",
        payload: {
          email: `phone.${uniqueTag()}@test.amrutam.local`,
          password: "SecurePass123!",
          firstName: "A",
          lastName: "B",
          ...(phone === undefined ? {} : { phone }),
        },
      });

    it.each([
      ["the longest E.164 number (15 digits)", "+123456789012345", 201],
      ["no phone at all", undefined, 201],
      ["16 digits", "+1234567890123456", 400],
      ["letters", "+91abcdefghij", 400],
      ["a missing plus sign", "919876543210", 400],
    ])("%s", async (_label, phone, expected) => {
      const res = await register(phone);
      if (res.statusCode === 201) data.trackUser(res.json().data.user.id);
      expect(res.statusCode).toBe(expected);
    });
  });

  describe("QA-30 consultation fee", () => {
    it("rejects an out-of-range fee on profile update and accepts the maximum", async () => {
      const { user } = await data.createDoctor();
      for (const [fee, expected] of [
        [100_000_000, 400],
        [0.001, 400],
        [-1, 400],
        [99_999_999.99, 200],
      ] as const) {
        const res = await app.inject({
          method: "PATCH",
          url: "/api/v1/doctors/me/profile",
          headers: authHeader(user),
          payload: { consultationFee: fee },
        });
        expect(res.statusCode, `fee ${fee}`).toBe(expected);
      }
    });

    it("rejects an empty profile update", async () => {
      const { user } = await data.createDoctor();
      const res = await app.inject({
        method: "PATCH",
        url: "/api/v1/doctors/me/profile",
        headers: authHeader(user),
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("QA-31 / QA-32 calendar dates", () => {
    it("accepts a leap day for bulk slots and rejects a non-leap one", async () => {
      const { user } = await data.createDoctor();
      const leap = await app.inject({
        method: "POST",
        url: "/api/v1/availability/bulk",
        headers: authHeader(user),
        payload: { date: "2028-02-29", startHour: 9, endHour: 10 },
      });
      expect(leap.statusCode).toBe(201);
      const notLeap = await app.inject({
        method: "POST",
        url: "/api/v1/availability/bulk",
        headers: authHeader(user),
        payload: { date: "2027-02-29", startHour: 9, endHour: 10 },
      });
      expect(notLeap.statusCode).toBe(400);
    });

    it("returns an empty result, not an error, for a past availableDate", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/search/doctors?availableDate=2000-01-01",
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toEqual([]);
    });
  });
});
