/**
 * Phase 2 edge cases (plan section 4, Phase 2 table): token types, account
 * state, MFA lifecycle, recovery codes, lockout, refresh rotation and admin
 * MFA enforcement.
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
import jwt from "jsonwebtoken";
import { UserRole } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { env } from "../../src/config/environment.js";
import { getRedisClient } from "../../src/config/redis.js";
import { authRepository } from "../../src/modules/auth/auth.repository.js";
import {
  authStateLoader,
  getAuthState,
  invalidateAuthState,
} from "../../src/shared/security/auth-state.js";
import {
  accessTokenFor,
  authHeader,
  buildTestApp,
  TEST_PASSWORD,
  TestData,
  totpFor,
  uniqueTag,
} from "../helpers/index.js";

describe("Auth security (Phase 2)", () => {
  let app: FastifyInstance;
  const data = new TestData();

  const post = (
    url: string,
    payload?: unknown,
    headers?: Record<string, string>,
  ) =>
    app.inject({
      method: "POST",
      url: `/api/v1/auth${url}`,
      payload: payload as object,
      headers,
    });
  const login = (email: string, password = TEST_PASSWORD) =>
    post("/login", { email, password });
  const me = (authorization: string) =>
    app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization },
    });

  async function mfaTicketFor(email: string) {
    const res = await login(email);
    expect(res.statusCode).toBe(200);
    return res.json().data.mfaTicket as string;
  }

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

  describe("QA-01 token types", () => {
    it("rejects an MFA ticket as a Bearer token on every protected route", async () => {
      const { user } = await data.createMfaUser({ role: UserRole.ADMIN });
      const ticket = await mfaTicketFor(user.email);
      const routes = [
        ["GET", "/api/v1/auth/me"],
        ["GET", "/api/v1/admin/analytics"],
        ["GET", "/api/v1/bookings/my-bookings"],
        ["POST", "/api/v1/auth/mfa/setup"],
      ] as const;
      for (const [method, url] of routes) {
        const res = await app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${ticket}` },
        });
        expect(res.statusCode, url).toBe(401);
      }
    });

    it("rejects tickets that are expired or signed with the access secret", async () => {
      const user = await data.createPatient();
      const base = { typ: "mfa_challenge" };
      const expired = jwt.sign(base, env.JWT_MFA_SECRET, {
        subject: user.id,
        audience: "amrutam-mfa",
        issuer: "amrutam-auth",
        jwtid: uniqueTag(),
        expiresIn: -10,
      });
      const wrongSecret = jwt.sign(base, env.JWT_ACCESS_SECRET, {
        subject: user.id,
        audience: "amrutam-mfa",
        issuer: "amrutam-auth",
        jwtid: uniqueTag(),
        expiresIn: 300,
      });
      for (const mfaTicket of [expired, wrongSecret]) {
        const res = await post("/mfa/login", {
          mfaTicket,
          totpToken: "123456",
        });
        expect(res.statusCode).toBe(401);
      }
    });

    it("rejects access tokens of the wrong type, audience or algorithm", async () => {
      const user = await data.createPatient();
      const claims = {
        email: user.email,
        role: user.role,
        ver: 0,
        mfaVerified: true,
      };
      const opts = { subject: user.id, issuer: "amrutam-auth", expiresIn: 300 };
      const forged = [
        jwt.sign({ ...claims, typ: "refresh" }, env.JWT_ACCESS_SECRET, {
          ...opts,
          audience: "amrutam-api",
        }),
        jwt.sign({ ...claims, typ: "access" }, env.JWT_ACCESS_SECRET, {
          ...opts,
          audience: "someone-else",
        }),
        jwt.sign({ ...claims, typ: "access" }, env.JWT_MFA_SECRET, {
          ...opts,
          audience: "amrutam-api",
        }),
        jwt.sign({ ...claims, typ: "access" }, "", {
          ...opts,
          audience: "amrutam-api",
          algorithm: "none",
        }),
        // The pre-Phase-2 format: no typ, aud or ver.
        jwt.sign(
          { userId: user.id, email: user.email, role: user.role },
          env.JWT_ACCESS_SECRET,
          { expiresIn: 300 },
        ),
      ];
      for (const token of forged) {
        expect((await me(`Bearer ${token}`)).statusCode).toBe(401);
      }
    });

    it("reports an expired access token with TOKEN_EXPIRED", async () => {
      const user = await data.createPatient();
      const res = await me(
        `Bearer ${accessTokenFor(user, { expiresInSec: -5 })}`,
      );
      expect(res.statusCode).toBe(401);
      expect(res.json().errorCode).toBe("TOKEN_EXPIRED");
    });
  });

  describe("QA-02 registration roles", () => {
    const register = (role?: string) =>
      post("/register", {
        email: `role.${uniqueTag()}@test.amrutam.local`,
        password: TEST_PASSWORD,
        firstName: "R",
        lastName: "L",
        ...(role ? { role } : {}),
      });

    it("defaults to PATIENT, allows DOCTOR, rejects ADMIN and unknown roles", async () => {
      const none = await register();
      expect(none.statusCode).toBe(201);
      data.trackUser(none.json().data.user.id);
      expect(none.json().data.user.role).toBe("PATIENT");

      const doctor = await register("DOCTOR");
      expect(doctor.statusCode).toBe(201);
      data.trackUser(doctor.json().data.user.id);
      expect(doctor.json().data.user.role).toBe("DOCTOR");

      for (const role of ["ADMIN", "admin", "SUPERUSER"]) {
        const res = await register(role);
        if (res.statusCode === 201) data.trackUser(res.json().data.user.id);
        expect(res.statusCode, role).toBe(400);
      }
    });
  });

  describe("QA-09 / QA-51 account state", () => {
    it("blocks an inactive account with 403 only after the correct password", async () => {
      const user = await data.createPatient({ isActive: false });
      const right = await login(user.email);
      expect(right.statusCode).toBe(403);
      expect(right.json().errorCode).toBe("ACCOUNT_DISABLED");
      const wrong = await login(user.email, "WrongPassword1!");
      expect(wrong.statusCode).toBe(401);
    });

    it("blocks MFA and recovery login for an account deactivated after the password step", async () => {
      const { user, secret, recoveryCodes } = await data.createMfaUser();
      const t1 = await mfaTicketFor(user.email);
      const t2 = await mfaTicketFor(user.email);
      await prisma.user.update({
        where: { id: user.id },
        data: { isActive: false },
      });
      expect(
        (
          await post("/mfa/login", {
            mfaTicket: t1,
            totpToken: totpFor(secret),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await post("/mfa/recovery-login", {
            mfaTicket: t2,
            recoveryCode: recoveryCodes[0],
          })
        ).statusCode,
      ).toBe(403);
    });

    it("refuses to refresh for a deactivated user", async () => {
      const user = await data.createPatient();
      const refreshToken = (await login(user.email)).json().data.tokens
        .refreshToken;
      await prisma.user.update({
        where: { id: user.id },
        data: { isActive: false },
      });
      expect((await post("/refresh-token", { refreshToken })).statusCode).toBe(
        401,
      );
    });

    it("rejects the token of a deleted user", async () => {
      const user = await data.createPatient();
      const header = authHeader(user).authorization;
      await prisma.user.delete({ where: { id: user.id } });
      expect((await me(header)).statusCode).toBe(401);
    });

    it("uses the role from the database, not the token", async () => {
      const user = await data.createPatient();
      const forgedAdmin = accessTokenFor(
        { ...user, role: UserRole.ADMIN },
        { mfaVerified: true },
      );
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/analytics",
        headers: { authorization: `Bearer ${forgedAdmin}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it("propagates a database failure during authentication as 500, not 401", async () => {
      const user = await data.createPatient();
      await invalidateAuthState(user.id);
      vi.spyOn(authStateLoader, "load").mockRejectedValueOnce(
        new Error("db down"),
      );
      const res = await me(authHeader(user).authorization);
      expect(res.statusCode).toBe(500);
    });
  });

  describe("QA-51 admin MFA", () => {
    it("requires an MFA-verified session on every admin capability", async () => {
      const admin = await data.createAdmin();
      const header = {
        authorization: authHeader(admin, { mfaVerified: false }).authorization,
      };
      const { doctor } = await data.createDoctor({ verified: false });
      const checks = [
        app.inject({
          method: "GET",
          url: "/api/v1/admin/analytics",
          headers: header,
        }),
        app.inject({
          method: "GET",
          url: "/api/v1/admin/audit-logs",
          headers: header,
        }),
        app.inject({
          method: "PATCH",
          url: `/api/v1/doctors/${doctor.id}/verify`,
          headers: header,
          payload: { isVerified: true },
        }),
      ];
      // Every route under /admin, including any added later.
      const adminRoutes = [
        ...new Set(
          app.routeTable
            .filter((r) => r.url.startsWith("/api/v1/admin/"))
            .map((r) => `${r.method} ${r.url}`),
        ),
      ];
      expect(adminRoutes.length).toBeGreaterThanOrEqual(5);
      for (const route of adminRoutes) {
        const [method, url] = route.split(" ") as [string, string];
        checks.push(
          app.inject({
            method: method as "GET",
            url: url.replace(":id", doctor.id),
            headers: header,
          }),
        );
      }
      for (const res of await Promise.all(checks)) {
        expect(res.statusCode).toBe(403);
        expect(res.json().errorCode).toBe("MFA_REQUIRED");
      }
    });

    it("lets an admin enrol, and the verify response grants an MFA-verified session", async () => {
      const admin = await data.createAdmin();
      const loginRes = await login(admin.email);
      expect(loginRes.statusCode).toBe(200);
      const access = `Bearer ${loginRes.json().data.tokens.accessToken}`;

      const blocked = await app.inject({
        method: "GET",
        url: "/api/v1/admin/analytics",
        headers: { authorization: access },
      });
      expect(blocked.statusCode).toBe(403);
      expect((await me(access)).statusCode).toBe(200);

      const setup = await post("/mfa/setup", undefined, {
        authorization: access,
      });
      expect(setup.statusCode).toBe(200);
      const verify = await post(
        "/mfa/verify",
        { token: totpFor(setup.json().data.secret) },
        { authorization: access },
      );
      expect(verify.statusCode).toBe(200);

      const verified = `Bearer ${verify.json().data.tokens.accessToken}`;
      const ok = await app.inject({
        method: "GET",
        url: "/api/v1/admin/analytics",
        headers: { authorization: verified },
      });
      expect(ok.statusCode).toBe(200);

      // A refreshed token keeps the MFA-verified status.
      const refreshed = await post("/refresh-token", {
        refreshToken: verify.json().data.tokens.refreshToken,
      });
      expect(refreshed.statusCode).toBe(200);
      const again = await app.inject({
        method: "GET",
        url: "/api/v1/admin/analytics",
        headers: {
          authorization: `Bearer ${refreshed.json().data.tokens.accessToken}`,
        },
      });
      expect(again.statusCode).toBe(200);
    });

    it("does not let an admin disable MFA", async () => {
      const { user, secret } = await data.createMfaUser({
        role: UserRole.ADMIN,
      });
      const res = await post(
        "/mfa/disable",
        { password: TEST_PASSWORD, totpToken: totpFor(secret) },
        authHeader(user, { mfaVerified: true }),
      );
      expect(res.statusCode).toBe(403);
    });
  });

  describe("QA-10 recovery codes", () => {
    it("accepts lower-case and spaced input, and rejects a used code", async () => {
      const { user, recoveryCodes } = await data.createMfaUser();
      const messy = ` ${recoveryCodes[0].toLowerCase().replace("-", " - ")} `;
      const first = await post("/mfa/recovery-login", {
        mfaTicket: await mfaTicketFor(user.email),
        recoveryCode: messy,
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().data.remainingRecoveryCodes).toBe(
        recoveryCodes.length - 1,
      );

      const reuse = await post("/mfa/recovery-login", {
        mfaTicket: await mfaTicketFor(user.email),
        recoveryCode: recoveryCodes[0],
      });
      expect(reuse.statusCode).toBe(401);
    });

    it("blocks recovery login on a locked account", async () => {
      const { user, recoveryCodes } = await data.createMfaUser();
      const ticket = await mfaTicketFor(user.email);
      await prisma.user.update({
        where: { id: user.id },
        data: {
          lockedUntil: new Date(Date.now() + 60_000),
          failedLoginAttempts: 5,
        },
      });
      const res = await post("/mfa/recovery-login", {
        mfaTicket: ticket,
        recoveryCode: recoveryCodes[0],
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().errorCode).toBe("ACCOUNT_LOCKED");
    });
  });

  describe("QA-11 MFA enrolment", () => {
    it("requires a current code to re-enrol, and keeps the old factor until verify", async () => {
      const { user, secret, recoveryCodes } = await data.createMfaUser();
      const header = authHeader(user, { mfaVerified: true });

      expect((await post("/mfa/setup", undefined, header)).statusCode).toBe(
        403,
      );
      expect(
        (await post("/mfa/setup", { totpToken: "000000" }, header)).statusCode,
      ).toBe(403);

      const setup = await post(
        "/mfa/setup",
        { totpToken: totpFor(secret) },
        header,
      );
      expect(setup.statusCode).toBe(200);
      const newSecret = setup.json().data.secret as string;

      // Not verified yet: the old authenticator and old codes still work.
      const oldLogin = await post("/mfa/login", {
        mfaTicket: await mfaTicketFor(user.email),
        totpToken: totpFor(secret),
      });
      expect(oldLogin.statusCode).toBe(200);

      const verify = await post(
        "/mfa/verify",
        { token: totpFor(newSecret) },
        header,
      );
      expect(verify.statusCode).toBe(200);

      // Now the new factor is active and the old recovery codes are gone.
      const newLogin = await post("/mfa/login", {
        mfaTicket: await mfaTicketFor(user.email),
        totpToken: totpFor(newSecret),
      });
      expect(newLogin.statusCode).toBe(200);
      const oldCode = await post("/mfa/recovery-login", {
        mfaTicket: await mfaTicketFor(user.email),
        recoveryCode: recoveryCodes[1],
      });
      expect(oldCode.statusCode).toBe(401);
    });

    it("rejects verify without a pending setup, and with a wrong code", async () => {
      const user = await data.createPatient();
      const header = authHeader(user);
      expect(
        (await post("/mfa/verify", { token: "123456" }, header)).statusCode,
      ).toBe(400);
      await post("/mfa/setup", undefined, header);
      expect(
        (await post("/mfa/verify", { token: "000000" }, header)).statusCode,
      ).toBe(400);
    });

    it("disables MFA only with both the password and a current code", async () => {
      const { user, secret } = await data.createMfaUser();
      const header = authHeader(user, { mfaVerified: true });
      expect(
        (
          await post(
            "/mfa/disable",
            { password: "Wrong1!aaaa", totpToken: totpFor(secret) },
            header,
          )
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await post(
            "/mfa/disable",
            { password: TEST_PASSWORD, totpToken: "000000" },
            header,
          )
        ).statusCode,
      ).toBe(401);
      const ok = await post(
        "/mfa/disable",
        { password: TEST_PASSWORD, totpToken: totpFor(secret) },
        header,
      );
      expect(ok.statusCode).toBe(200);
      const plain = await login(user.email);
      expect(plain.json().data.mfaRequired).toBe(false);
    });
  });

  describe("QA-12 / QA-13 lockout and attempt limits", () => {
    it("locks after 5 failures and a success resets the counter", async () => {
      const user = await data.createPatient();
      for (let i = 0; i < 3; i++) await login(user.email, "WrongPassword1!");
      expect((await login(user.email)).statusCode).toBe(200);
      let row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(row.failedLoginAttempts).toBe(0);

      for (let i = 0; i < 5; i++) await login(user.email, "WrongPassword1!");
      row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
      expect((await login(user.email)).statusCode).toBe(403);
    });

    it("counts parallel wrong passwords without losing any", async () => {
      const user = await data.createPatient();
      await Promise.all(
        Array.from({ length: 4 }, () => login(user.email, "WrongPassword1!")),
      );
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
      });
      expect(row.failedLoginAttempts).toBe(4);
      expect(row.lockedUntil).toBeNull();
    });

    it("counts wrong MFA codes towards the account lockout", async () => {
      const { user } = await data.createMfaUser();
      const ticket = await mfaTicketFor(user.email);
      for (let i = 0; i < 5; i++) {
        expect(
          (await post("/mfa/login", { mfaTicket: ticket, totpToken: "000000" }))
            .statusCode,
        ).toBe(401);
      }
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
      });
      expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    });

    it("fails closed with 503 when the MFA attempt store is unavailable", async () => {
      const { user, secret } = await data.createMfaUser();
      const ticket = await mfaTicketFor(user.email);
      vi.spyOn(getRedisClient(), "mget").mockRejectedValueOnce(
        new Error("redis down"),
      );
      const res = await post("/mfa/login", {
        mfaTicket: ticket,
        totpToken: totpFor(secret),
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().errorCode).toBe("SERVICE_UNAVAILABLE");
    });

    it("burns a ticket after it has been used once", async () => {
      const { user, secret } = await data.createMfaUser();
      const ticket = await mfaTicketFor(user.email);
      expect(
        (
          await post("/mfa/login", {
            mfaTicket: ticket,
            totpToken: totpFor(secret),
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await post("/mfa/login", {
            mfaTicket: ticket,
            totpToken: totpFor(secret),
          })
        ).statusCode,
      ).toBe(401);
    });
  });

  describe("QA-40 refresh tokens", () => {
    async function session() {
      const user = await data.createPatient();
      const tokens = (await login(user.email)).json().data.tokens;
      return { user, tokens };
    }

    it("returns an opaque refresh token that is stored only as a hash", async () => {
      const { user, tokens } = await session();
      expect(tokens.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const rows = await prisma.refreshToken.findMany({
        where: { userId: user.id },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].tokenHash).not.toBe(tokens.refreshToken);
    });

    it("revokes the whole family when a rotated token is reused", async () => {
      const { tokens } = await session();
      const rotated = await post("/refresh-token", {
        refreshToken: tokens.refreshToken,
      });
      expect(rotated.statusCode).toBe(200);
      const newer = rotated.json().data.tokens.refreshToken;

      expect(
        (await post("/refresh-token", { refreshToken: tokens.refreshToken }))
          .statusCode,
      ).toBe(401);
      // The legitimate newer token is revoked too.
      expect(
        (await post("/refresh-token", { refreshToken: newer })).statusCode,
      ).toBe(401);
    });

    it("lets exactly one of two concurrent refreshes win", async () => {
      const { tokens } = await session();
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          post("/refresh-token", { refreshToken: tokens.refreshToken }),
        ),
      );
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    });

    it("logout ends the session and is idempotent", async () => {
      const { tokens } = await session();
      expect(
        (await post("/logout", { refreshToken: tokens.refreshToken }))
          .statusCode,
      ).toBe(204);
      expect(
        (await post("/logout", { refreshToken: tokens.refreshToken }))
          .statusCode,
      ).toBe(204);
      expect(
        (await post("/logout", { refreshToken: "never-issued" })).statusCode,
      ).toBe(204);
      expect(
        (await post("/refresh-token", { refreshToken: tokens.refreshToken }))
          .statusCode,
      ).toBe(401);
    });

    it("logout-all invalidates access tokens (even cached ones) and refresh tokens", async () => {
      const { user, tokens } = await session();
      const second = (await login(user.email)).json().data.tokens;
      const access = `Bearer ${tokens.accessToken}`;
      expect((await me(access)).statusCode).toBe(200); // populates the auth-state cache
      expect((await getAuthState(user.id))?.tokenVersion).toBe(0);

      expect(
        (await post("/logout-all", undefined, { authorization: access }))
          .statusCode,
      ).toBe(204);
      expect((await me(access)).statusCode).toBe(401);
      expect((await me(`Bearer ${second.accessToken}`)).statusCode).toBe(401);
      expect(
        (await post("/refresh-token", { refreshToken: second.refreshToken }))
          .statusCode,
      ).toBe(401);

      // A fresh login works and carries the new token version.
      const fresh = (await login(user.email)).json().data.tokens;
      expect((await me(`Bearer ${fresh.accessToken}`)).statusCode).toBe(200);
    });

    it("rejects an expired refresh token", async () => {
      const { user, tokens } = await session();
      await prisma.refreshToken.updateMany({
        where: { userId: user.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect(
        (await post("/refresh-token", { refreshToken: tokens.refreshToken }))
          .statusCode,
      ).toBe(401);
    });

    it("propagates a database failure during refresh as 500, not 401", async () => {
      vi.spyOn(authRepository, "findRefreshTokenByHash").mockRejectedValueOnce(
        new Error("db down"),
      );
      const res = await post("/refresh-token", {
        refreshToken: "x".repeat(43),
      });
      expect(res.statusCode).toBe(500);
    });
  });
});
