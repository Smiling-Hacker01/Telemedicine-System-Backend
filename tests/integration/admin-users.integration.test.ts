/** Phase 9 admin user management over HTTP. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { adminUsersService } from "../../src/modules/admin/admin-users.service.js";
import {
  TEST_PASSWORD,
  TestData,
  authHeader,
  buildTestApp,
  totpFor,
  uniqueTag,
} from "../helpers/index.js";

describe("Admin user management (Phase 9)", () => {
  let app: FastifyInstance;
  let admin: User;
  let adminSecret: string;
  const data = new TestData();
  const reason = "Requested in support ticket 1234";

  const call = (
    method: "GET" | "POST",
    url: string,
    payload?: object,
    as: User = admin,
  ) =>
    app.inject({
      method,
      url: `/api/v1/admin/users${url}`,
      headers: authHeader(as),
      payload,
    });
  const login = (email: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password: TEST_PASSWORD },
    });
  const refresh = (refreshToken: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/auth/refresh-token",
      payload: { refreshToken },
    });
  const me = (accessToken: string) =>
    app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${accessToken}` },
    });

  beforeAll(async () => {
    app = await buildTestApp();
    const created = await data.createMfaUser({ role: "ADMIN" });
    admin = created.user;
    adminSecret = created.secret;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await data.cleanup();
    await app.close();
  });

  it("lists, searches and filters", async () => {
    const tag = uniqueTag();
    const patient = await data.createUser({
      firstName: `Find${tag}`,
      emailVerified: false,
    });
    const doctor = await data.createDoctor({ lastName: `Find${tag}` });
    const ids = async (query: string) => {
      const res = await call("GET", `?q=find${tag}${query}`);
      expect(res.statusCode).toBe(200);
      return res.json().data.map((u: { id: string }) => u.id);
    };
    expect((await ids("")).sort()).toEqual([patient.id, doctor.user.id].sort());
    expect(await ids("&role=DOCTOR")).toEqual([doctor.user.id]);
    expect(await ids("&emailVerified=false")).toEqual([patient.id]);
    expect(await ids("&active=false")).toEqual([]);
    expect(await ids("&locked=true")).toEqual([]);
    expect(await ids("&locked=false")).toHaveLength(2);
    expect(await ids("&page=2&limit=1")).toHaveLength(1);

    const one = await call("GET", `/${doctor.user.id}`);
    expect(one.json().data.user).toMatchObject({
      doctorId: doctor.doctor.id,
      doctorVerified: true,
      locked: false,
    });
    expect(
      (await call("GET", "/00000000-0000-4000-8000-000000000000")).statusCode,
    ).toBe(404);
  });

  it("deactivation ends every session at once; activation restores sign-in", async () => {
    const user = await data.createPatient();
    const { tokens } = (await login(user.email)).json().data;
    expect((await me(tokens.accessToken)).statusCode).toBe(200); // caches state

    expect(
      (await call("POST", `/${user.id}/deactivate`, { reason: "short" }))
        .statusCode,
    ).toBe(400);
    const off = await call("POST", `/${user.id}/deactivate`, { reason });
    expect(off.statusCode).toBe(200);
    expect(off.json().data.user.isActive).toBe(false);
    expect((await me(tokens.accessToken)).statusCode).toBe(401);
    expect((await refresh(tokens.refreshToken)).statusCode).toBe(401);
    expect((await login(user.email)).json().errorCode).toBe("ACCOUNT_DISABLED");
    expect(
      (await call("POST", `/${user.id}/deactivate`, { reason })).statusCode,
    ).toBe(409);

    expect(
      (await call("POST", `/${user.id}/activate`, { reason })).statusCode,
    ).toBe(200);
    expect(
      (await call("POST", `/${user.id}/activate`, { reason })).statusCode,
    ).toBe(409);
    expect((await login(user.email)).statusCode).toBe(200);
    // The old tokens stay dead.
    expect((await me(tokens.accessToken)).statusCode).toBe(401);

    const audit = await prisma.auditLog.findMany({
      where: { actorId: admin.id, resourceId: user.id },
      orderBy: { timestamp: "asc" },
      select: { action: true, metadata: true },
    });
    expect(audit).toEqual([
      { action: "ADMIN_USER_DEACTIVATED", metadata: { reason } },
      { action: "ADMIN_USER_ACTIVATED", metadata: { reason } },
    ]);
  });

  it("protects the caller and the last active administrator", async () => {
    expect(
      (await call("POST", `/${admin.id}/deactivate`, { reason })).statusCode,
    ).toBe(403);

    const other = await data.createAdmin();
    // Other test files create admins in this database, so the count is stubbed.
    const count = vi
      .spyOn(adminUsersService, "countOtherActiveAdmins")
      .mockResolvedValue(0);
    const last = await call("POST", `/${other.id}/deactivate`, { reason });
    count.mockRestore();
    expect(last.statusCode).toBe(409);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: other.id } }))
        .isActive,
    ).toBe(true);
    expect(
      (await call("POST", `/${other.id}/deactivate`, { reason })).statusCode,
    ).toBe(200);
  });

  it("the active-admin count leaves out the target, inactive admins and others", async () => {
    const target = await data.createAdmin();
    const counts = await prisma.$transaction(
      async (tx) => {
        const count = () =>
          adminUsersService.countOtherActiveAdmins(tx, target.id);
        const before = await count();
        // Changes made and seen in this transaction only.
        await tx.user.update({
          where: { id: target.id },
          data: { isActive: false },
        });
        const targetGone = await count();
        await tx.user.update({
          where: { id: admin.id },
          data: { isActive: false },
        });
        const otherGone = await count();
        await tx.user.update({
          where: { id: admin.id },
          data: { isActive: true },
        });
        return { before, targetGone, otherGone };
      },
      { isolationLevel: "RepeatableRead" },
    );
    expect(counts.before).toBeGreaterThanOrEqual(1);
    expect(counts.targetGone).toBe(counts.before);
    expect(counts.otherGone).toBe(counts.before - 1);
  });

  it("unlocks a locked account", async () => {
    const user = await data.createPatient();
    expect(
      (await call("POST", `/${user.id}/unlock`, { reason })).statusCode,
    ).toBe(409);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        failedLoginAttempts: 5,
        lockedUntil: new Date(Date.now() + 600_000),
      },
    });
    expect((await login(user.email)).json().errorCode).toBe("ACCOUNT_LOCKED");
    const res = await call("POST", `/${user.id}/unlock`, { reason });
    expect(res.json().data.user).toMatchObject({
      locked: false,
      failedLoginAttempts: 0,
    });
    expect((await login(user.email)).statusCode).toBe(200);
  });

  it("resets MFA only with a fresh code from the admin's own authenticator", async () => {
    const { user: target, secret } = await data.createMfaUser();
    const url = `/${target.id}/reset-mfa`;
    // The target's code is not the admin's.
    const denied = await call("POST", url, {
      reason,
      totpToken: totpFor(secret),
    });
    expect(denied.statusCode).toBe(403);
    const adminRow = await prisma.user.findUniqueOrThrow({
      where: { id: admin.id },
    });
    expect(adminRow.failedLoginAttempts).toBe(1);

    const ok = await call("POST", url, {
      reason,
      totpToken: totpFor(adminSecret),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.user.mfaEnabled).toBe(false);
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: target.id },
    });
    expect(row).toMatchObject({
      mfaSecret: null,
      mfaRecoveryCodes: [],
      tokenVersion: target.tokenVersion + 1,
    });
    expect((await login(target.email)).json().data.mfaRequired).toBe(false);

    const again = await call("POST", url, {
      reason,
      totpToken: totpFor(adminSecret),
    });
    expect(again.statusCode).toBe(409);
    const self = await call("POST", `/${admin.id}/reset-mfa`, {
      reason,
      totpToken: totpFor(adminSecret),
    });
    expect(self.statusCode).toBe(403);
  });

  it("wrong codes lock the admin out of MFA resets, even with a right code", async () => {
    const attacker = await data.createMfaUser({ role: "ADMIN" });
    const { user: target } = await data.createMfaUser();
    const attempt = (totpToken: string) =>
      call(
        "POST",
        `/${target.id}/reset-mfa`,
        { reason, totpToken },
        attacker.user,
      );
    const right = totpFor(attacker.secret);
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      expect((await attempt(wrong)).statusCode).toBe(403);
    }
    const locked = await attempt(totpFor(attacker.secret));
    expect(locked.statusCode).toBe(403);
    expect(locked.json().errorCode).toBe("ACCOUNT_LOCKED");
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: target.id } }))
        .mfaEnabled,
    ).toBe(true);
  });

  it("disabling your own MFA enforces the same lockout", async () => {
    const { user, secret } = await data.createMfaUser();
    const disable = (password: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/disable",
        headers: authHeader(user, { mfaVerified: true }),
        payload: { password, totpToken: totpFor(secret) },
      });
    for (let i = 0; i < 5; i++) {
      expect((await disable("wrong-password")).statusCode).toBe(401);
    }
    expect((await disable(TEST_PASSWORD)).json().errorCode).toBe(
      "ACCOUNT_LOCKED",
    );
  });

  it("is closed to everyone else", async () => {
    const patient = await data.createPatient();
    expect((await call("GET", "", undefined, patient)).statusCode).toBe(403);
    expect(
      (await call("POST", `/${admin.id}/deactivate`, {}, patient)).statusCode,
    ).toBe(403);
  });
});
