/**
 * QA-13: credential endpoints have their own low limit, per IP and (for
 * login) per target email. Uses a small limit, so the app is imported after
 * overriding the environment.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const LIMIT = 3;

describe("Auth rate limits", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    vi.resetModules();
    process.env.AUTH_RATE_LIMIT_MAX_PER_MINUTE = String(LIMIT);
    const { buildTestApp } = await import("../helpers/app.js");
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.AUTH_RATE_LIMIT_MAX_PER_MINUTE;
  });

  const loginFrom = (ip: string, email: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: ip,
      payload: { email, password: "WrongPassword1!" },
    });

  it("limits each IP across different accounts", async () => {
    const ip = "10.13.0.1";
    for (let i = 0; i < LIMIT; i++) {
      expect(
        (await loginFrom(ip, `nobody${i}@test.amrutam.local`)).statusCode,
      ).toBe(401);
    }
    const res = await loginFrom(ip, "another@test.amrutam.local");
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({
      status: 429,
      errorCode: "RATE_LIMIT_EXCEEDED",
    });
    expect(res.headers["retry-after"]).toBeDefined();

    // Another IP is unaffected.
    expect(
      (await loginFrom("10.13.0.2", "another@test.amrutam.local")).statusCode,
    ).toBe(401);
  });

  it("limits each target email across different IPs", async () => {
    const email = "target.account@test.amrutam.local";
    for (let i = 0; i < LIMIT; i++) {
      expect((await loginFrom(`10.13.1.${i + 1}`, email)).statusCode).toBe(401);
    }
    const res = await loginFrom("10.13.1.200", email);
    expect(res.statusCode).toBe(429);
    expect(res.json().errorCode).toBe("RATE_LIMIT_EXCEEDED");
    expect(res.headers["retry-after"]).toBeDefined();
  });

  it("treats email case and surrounding spaces as the same account", async () => {
    const ips = ["10.13.2.1", "10.13.2.2", "10.13.2.3", "10.13.2.4"];
    const variants = [
      "Case.Test@test.amrutam.local",
      " case.test@TEST.amrutam.local",
      "CASE.TEST@test.amrutam.local ",
    ];
    for (let i = 0; i < LIMIT; i++) {
      expect((await loginFrom(ips[i]!, variants[i]!)).statusCode).toBe(401);
    }
    expect(
      (await loginFrom(ips[3]!, "case.test@test.amrutam.local")).statusCode,
    ).toBe(429);
  });

  it("applies to the other credential endpoints too", async () => {
    const ip = "10.13.3.1";
    for (let i = 0; i < LIMIT; i++) {
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/login",
        remoteAddress: ip,
        payload: { mfaTicket: "x", totpToken: "123456" },
      });
    }
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/login",
      remoteAddress: ip,
      payload: { mfaTicket: "x", totpToken: "123456" },
    });
    expect(res.statusCode).toBe(429);
  });
});
