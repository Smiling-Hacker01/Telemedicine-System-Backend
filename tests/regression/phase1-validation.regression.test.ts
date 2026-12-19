/**
 * Phase 1 regression tests: error handling & input validation.
 * Every test asserts the CORRECT behaviour; `knownBug` marks those not fixed yet.
 */
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { UserRole } from "@prisma/client";
import { env } from "../../src/config/environment.js";
import {
  authHeader,
  buildTestApp,
  knownBug,
  TestData,
  uniqueTag,
} from "../helpers/index.js";
import { ConsultationStatus } from "@prisma/client";

describe("Phase 1 — error handling & validation", () => {
  let app: FastifyInstance;
  const data = new TestData();

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  knownBug(
    "QA-04a: a request body that fails Zod validation returns 400 with field errors",
    async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { email: "not-an-email", password: "" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().errorCode).toBe("REQUEST_VALIDATION_FAILED");
    },
  );

  knownBug("QA-04b: malformed JSON returns 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: "{bad",
    });
    expect(res.statusCode).toBe(400);
  });

  knownBug(
    "QA-04c: exceeding the global rate limit returns 429 with Retry-After",
    async () => {
      let last = await app.inject({
        method: "GET",
        url: "/api/v1/search/doctors?limit=999",
        remoteAddress: "10.4.4.4",
      });
      for (let i = 0; i < env.RATE_LIMIT_MAX_PER_MINUTE; i++) {
        last = await app.inject({
          method: "GET",
          url: "/api/v1/search/doctors?limit=999",
          remoteAddress: "10.4.4.4",
        });
      }
      expect(last.statusCode).toBe(429);
      expect(last.headers["retry-after"]).toBeDefined();
    },
  );

  knownBug(
    "QA-27: a non-UUID path parameter returns 400, not 500",
    async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/doctors/not-a-uuid",
      });
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-28: an invalid status filter on my-bookings returns 400",
    async () => {
      const patient = await data.createPatient();
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings?status=BOGUS",
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-29: a phone number longer than 20 characters returns 400",
    async () => {
      const email = `phone.${uniqueTag()}@test.amrutam.local`;
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/register",
        payload: {
          email,
          password: "SecurePass123!",
          firstName: "A",
          lastName: "B",
          phone: "+9198765432101234567890",
        },
      });
      if (res.statusCode === 201) data.trackUser(res.json().data.user.id);
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-30: a consultation fee above Decimal(10,2) returns 400",
    async () => {
      const doctorUser = await data.createUser({ role: UserRole.DOCTOR });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/doctors/profile",
        headers: authHeader(doctorUser),
        payload: {
          licenseNumber: `LIC-${uniqueTag()}`,
          specialties: ["General"],
          experienceYears: 3,
          consultationFee: 1_000_000_000,
        },
      });
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-31: bulk slot generation rejects an impossible calendar date (2030-02-31)",
    async () => {
      const { user } = await data.createDoctor();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/availability/bulk",
        headers: authHeader(user),
        payload: { date: "2030-02-31", startHour: 9, endHour: 10 },
      });
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-32a: search rejects an impossible availableDate with 400, not 500",
    async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/search/doctors?availableDate=2030-13-01",
      });
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-43a: an unknown route returns an RFC 7807 problem document",
    async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/does-not-exist",
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({
        status: 404,
        errorCode: expect.any(String),
        correlationId: expect.any(String),
      });
    },
  );

  knownBug(
    "QA-43b: the same booking body with a different key order is treated as the same idempotent request",
    async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const patient = await data.createPatient();
      const key = `idem-${uniqueTag()}`;
      data.trackIdempotencyKey(key);
      const headers = { ...authHeader(patient), "idempotency-key": key };
      const first = await app.inject({
        method: "POST",
        url: "/api/v1/bookings/",
        headers,
        payload: { slotId: slot.id, consultationType: "VIDEO" },
      });
      expect(first.statusCode).toBe(201);
      const replay = await app.inject({
        method: "POST",
        url: "/api/v1/bookings/",
        headers,
        payload: { consultationType: "VIDEO", slotId: slot.id },
      });
      expect(replay.statusCode).toBe(201);
      expect(replay.headers["x-idempotent-replay"]).toBe("true");
    },
  );

  knownBug(
    "QA-45a: a password longer than 72 bytes (bcrypt limit) is rejected with 400",
    async () => {
      const email = `longpw.${uniqueTag()}@test.amrutam.local`;
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/register",
        payload: {
          email,
          password: `Aa1!${"x".repeat(80)}`,
          firstName: "A",
          lastName: "B",
        },
      });
      if (res.statusCode === 201) data.trackUser(res.json().data.user.id);
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-45b: an unbounded medication name (10k chars) is rejected with 400",
    async () => {
      const { user: doctorUser, doctor } = await data.createDoctor();
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.IN_PROGRESS,
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/prescriptions/",
        headers: authHeader(doctorUser),
        payload: {
          consultationId: consultation.id,
          diagnosis: "Test diagnosis",
          medications: [
            {
              name: "x".repeat(10_000),
              dosage: "1",
              frequency: "daily",
              durationDays: 1,
            },
          ],
        },
      });
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug(
    "QA-45c: surrounding whitespace in an email is trimmed, not rejected",
    async () => {
      const email = `trim.${uniqueTag()}@test.amrutam.local`;
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/register",
        payload: {
          email: `  ${email}  `,
          password: "SecurePass123!",
          firstName: "A",
          lastName: "B",
        },
      });
      if (res.statusCode === 201) data.trackUser(res.json().data.user.id);
      expect(res.statusCode).toBe(201);
      expect(res.json().data.user.email).toBe(email);
    },
  );
});
