/**
 * The HTTP error contract (Phase 1): every error is an RFC 7807 problem
 * document with a stable errorCode, a correlation ID, and field-level details
 * for validation failures.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { env } from "../../src/config/environment.js";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

describe("HTTP error contract", () => {
  let app: FastifyInstance;
  const data = new TestData();

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  it("returns field-level errors with location and dotted path", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: {
        email: "nope",
        password: "short",
        firstName: "",
        lastName: "B",
      },
      headers: { "x-correlation-id": "client-abc-123" },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body).toMatchObject({
      type: "https://api.amrutam.co.in/errors/request-validation-failed",
      title: "ValidationError",
      status: 400,
      errorCode: "REQUEST_VALIDATION_FAILED",
      instance: "/api/v1/auth/register",
      correlationId: "client-abc-123",
    });
    expect(res.headers["x-correlation-id"]).toBe("client-abc-123");
    const paths = body.errors.map((e: { path: string }) => e.path);
    expect(paths).toEqual(
      expect.arrayContaining(["email", "password", "firstName"]),
    );
    for (const e of body.errors) {
      expect(e).toMatchObject({
        location: "body",
        message: expect.any(String),
        code: expect.any(String),
      });
    }
  });

  it("reports nested array paths", async () => {
    const { user } = await data.createDoctor();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/prescriptions/",
      headers: authHeader(user),
      payload: {
        consultationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
        diagnosis: "Fever",
        medications: [
          { name: "ok", dosage: "1", frequency: "daily", durationDays: 1 },
          { name: "", dosage: "1", frequency: "daily", durationDays: 0 },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
    const paths = res.json().errors.map((e: { path: string }) => e.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "medications.1.name",
        "medications.1.durationDays",
      ]),
    );
  });

  it("labels querystring and params failures with their location", async () => {
    const q = await app.inject({
      method: "GET",
      url: "/api/v1/search/doctors?page=0",
    });
    expect(q.statusCode).toBe(400);
    expect(q.json().errors[0]).toMatchObject({
      location: "querystring",
      path: "page",
    });

    const p = await app.inject({ method: "GET", url: "/api/v1/doctors/123" });
    expect(p.statusCode).toBe(400);
    expect(p.json().errors[0]).toMatchObject({
      location: "params",
      path: "id",
    });
  });

  it("validates before authenticating, so anonymous junk gets 400 not 500", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/bookings/not-a-uuid",
    });
    expect(res.statusCode).toBe(400);
  });

  it("still returns 401 for a well-formed anonymous request to a protected route", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/bookings/3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().errorCode).toBeDefined();
  });

  it("maps malformed JSON, empty JSON and wrong content type to 4xx problems", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: '{"email":',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().errorCode).toBe("MALFORMED_JSON_BODY");

    const empty = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: "",
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().errorCode).toBe("EMPTY_JSON_BODY");

    const media = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/xml" },
      payload: "<a/>",
    });
    expect(media.statusCode).toBe(415);
    expect(media.json().errorCode).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("rejects a body larger than the limit with 413", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({
        email: "a@b.co",
        password: "x".repeat(2 * 1024 * 1024),
      }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().errorCode).toBe("PAYLOAD_TOO_LARGE");
  });

  it("returns a 414 problem document for an over-long path parameter", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/doctors/${"x".repeat(500)}`,
    });
    expect(res.statusCode).toBe(414);
    expect(res.json()).toMatchObject({
      status: 414,
      errorCode: "URI_TOO_LONG",
      correlationId: expect.any(String),
    });
    expect(res.headers["x-correlation-id"]).toBe(res.json().correlationId);
  });

  it("returns a 404 problem document for unknown routes and methods", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/search/doctors?x=1",
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      status: 404,
      errorCode: "ROUTE_NOT_FOUND",
      detail: "Route DELETE /api/v1/search/doctors does not exist",
    });
  });

  it("replaces an unsafe or over-long caller correlation ID", async () => {
    for (const bad of ["x".repeat(129), "abc def", "<script>"]) {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/does-not-exist",
        headers: { "x-correlation-id": bad },
      });
      expect(res.headers["x-correlation-id"]).not.toBe(bad);
      expect(res.json().correlationId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("keeps rate-limit headers on the 429 problem document", async () => {
    const ip = "10.43.43.43";
    let last;
    for (let i = 0; i <= env.RATE_LIMIT_MAX_PER_MINUTE; i++) {
      last = await app.inject({
        method: "GET",
        url: "/api/v1/search/doctors",
        remoteAddress: ip,
      });
    }
    expect(last!.statusCode).toBe(429);
    expect(last!.json()).toMatchObject({
      status: 429,
      errorCode: "RATE_LIMIT_EXCEEDED",
    });
    expect(last!.headers["retry-after"]).toBeDefined();
    expect(last!.headers["x-ratelimit-limit"]).toBeDefined();
  });

  it("rejects reuse of an idempotency key with a different body (422)", async () => {
    const { doctor } = await data.createDoctor();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const slot2 = await data.createSlot({
      doctorId: doctor.id,
      startsInMinutes: 300,
    });
    const patient = await data.createPatient();
    const key = `idem-${uniqueTag()}`;
    data.trackIdempotencyKey(key);
    const headers = { ...authHeader(patient), "idempotency-key": key };

    const first = await app.inject({
      method: "POST",
      url: "/api/v1/bookings/",
      headers,
      payload: { slotId: slot.id },
    });
    expect(first.statusCode).toBe(201);
    const other = await app.inject({
      method: "POST",
      url: "/api/v1/bookings/",
      headers,
      payload: { slotId: slot2.id },
    });
    expect(other.statusCode).toBe(422);
  });

  it("treats an applied default as the same request on replay", async () => {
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
      payload: { slotId: slot.id },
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
    expect(replay.json().data.consultation.id).toBe(
      first.json().data.consultation.id,
    );
  });

  it("trims and lower-cases email at registration and login", async () => {
    const tag = uniqueTag();
    const reg = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: {
        email: `  Mixed.${tag}@Test.Amrutam.Local `,
        password: "SecurePass123!",
        firstName: " Ann ",
        lastName: "Lee",
      },
    });
    expect(reg.statusCode).toBe(201);
    data.trackUser(reg.json().data.user.id);
    expect(reg.json().data.user.email).toBe(`mixed.${tag}@test.amrutam.local`);
    expect(reg.json().data.user.firstName).toBe("Ann");

    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: {
        email: `MIXED.${tag}@TEST.AMRUTAM.LOCAL`,
        password: "SecurePass123!",
      },
    });
    expect(login.statusCode).toBe(200);
  });
});
