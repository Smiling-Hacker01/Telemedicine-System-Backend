/**
 * Phase 9 identity flows over HTTP: email verification, resend limits,
 * forgot / reset / change password, and the email gate on booking.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { UserTokenPurpose, type User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { getRedisClient } from "../../src/config/redis.js";
import { sha256Hex } from "../../src/shared/security/tokens.js";
import { hashPassword } from "../../src/shared/security/hash.js";
import { identityService } from "../../src/modules/auth/identity.service.js";
import {
  TEST_PASSWORD,
  TestData,
  authHeader,
  buildTestApp,
  lastEmailedToken,
  recordedEmails,
  uniqueTag,
} from "../helpers/index.js";

describe("Identity (Phase 9)", () => {
  let app: FastifyInstance;
  const data = new TestData();

  const post = (url: string, payload?: object, headers = {}) =>
    app.inject({ method: "POST", url: `/api/v1${url}`, payload, headers });
  const get = (url: string, headers = {}) =>
    app.inject({ method: "GET", url: `/api/v1${url}`, headers });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  /** Registers through the API; returns the email and the session. */
  async function register(role: "PATIENT" | "DOCTOR" = "PATIENT") {
    const email = `id9.${uniqueTag()}@test.amrutam.local`;
    const res = await post("/auth/register", {
      email,
      password: "Phase9-Start-Pass1",
      firstName: "Nila",
      lastName: "Nine",
      role,
    });
    expect(res.statusCode).toBe(201);
    data.trackUser(res.json().data.user.id);
    return {
      email,
      id: res.json().data.user.id as string,
      tokens: res.json().data.tokens as {
        accessToken: string;
        refreshToken: string;
      },
      user: res.json().data.user,
    };
  }

  const login = (email: string, password: string) =>
    post("/auth/login", { email, password });

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  describe("email verification", () => {
    it("registration emails a single-use link and stores only its digest", async () => {
      const reg = await register();
      expect(reg.user.emailVerified).toBe(false);

      const [email] = recordedEmails(reg.email);
      expect(email).toMatchObject({ template: "email-verification" });
      expect(email!.vars).toMatchObject({
        firstName: "Nila",
        expiresInHours: 24,
        verifyUrl: expect.stringMatching(
          /^http:\/\/localhost:3000\/verify-email\?token=[A-Za-z0-9_-]{43}$/,
        ),
      });
      const token = lastEmailedToken(reg.email, "email-verification");
      const rows = await prisma.userToken.findMany({
        where: { userId: reg.id },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.tokenHash).toBe(sha256Hex(token));
      expect(JSON.stringify(rows)).not.toContain(token);
      const hours =
        (rows[0]!.expiresAt.getTime() - rows[0]!.createdAt.getTime()) / 3600e3;
      expect(hours).toBeCloseTo(24, 1);
    });

    it("the link verifies the email once; me and the session see it at once", async () => {
      const reg = await register();
      const token = lastEmailedToken(reg.email, "email-verification");
      // Warm the auth-state cache with the unverified state first.
      expect(
        (await get("/auth/me", bearer(reg.tokens.accessToken))).json().data.user
          .emailVerified,
      ).toBe(false);

      const ok = await post("/auth/verify-email", { token });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data).toEqual({ emailVerified: true });
      expect(
        (await get("/auth/me", bearer(reg.tokens.accessToken))).json().data.user
          .emailVerified,
      ).toBe(true);

      const again = await post("/auth/verify-email", { token });
      expect(again.statusCode).toBe(400);
      expect(again.json().errorCode).toBe("INVALID_OR_EXPIRED_TOKEN");
      const audit = await prisma.auditLog.findMany({
        where: { actorId: reg.id, action: { startsWith: "AUTH_EMAIL_VERIF" } },
        select: { action: true, outcome: true, metadata: true },
      });
      expect(audit).toEqual(
        expect.arrayContaining([
          { action: "AUTH_EMAIL_VERIFIED", outcome: "SUCCESS", metadata: null },
          {
            action: "AUTH_EMAIL_VERIFY_FAILED",
            outcome: "FAILURE",
            metadata: { reason: "token already used" },
          },
        ]),
      );
    });

    it("refuses expired, unknown, malformed and deleted-user tokens alike", async () => {
      const expired = await register();
      const t1 = lastEmailedToken(expired.email, "email-verification");
      await prisma.userToken.updateMany({
        where: { userId: expired.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const deleted = await register();
      const t2 = lastEmailedToken(deleted.email, "email-verification");
      await prisma.user.delete({ where: { id: deleted.id } });

      for (const token of [t1, t2, "A".repeat(43)]) {
        const res = await post("/auth/verify-email", { token });
        expect(res.statusCode).toBe(400);
        expect(res.json().errorCode).toBe("INVALID_OR_EXPIRED_TOKEN");
      }
      const malformed = await post("/auth/verify-email", { token: "short" });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json().errorCode).toBe("REQUEST_VALIDATION_FAILED");
      expect(
        (await prisma.user.findUnique({ where: { id: expired.id } }))!
          .isEmailVerified,
      ).toBe(false);
    });

    it("a token proves only its own purpose", async () => {
      const reg = await register();
      await post("/auth/forgot-password", { email: reg.email });
      const reset = lastEmailedToken(reg.email, "password-reset");
      const verify = lastEmailedToken(reg.email, "email-verification");
      expect(
        (await post("/auth/verify-email", { token: reset })).statusCode,
      ).toBe(400);
      expect(
        (
          await post("/auth/reset-password", {
            token: verify,
            newPassword: "Another-Pass-123",
          })
        ).statusCode,
      ).toBe(400);
    });

    it("resend: a new link replaces the old one, with a cooldown and an hourly cap", async () => {
      const reg = await register();
      const first = lastEmailedToken(reg.email, "email-verification");
      const resend = () =>
        post(
          "/auth/verify-email/resend",
          undefined,
          bearer(reg.tokens.accessToken),
        );

      const ok = await resend();
      expect(ok.statusCode).toBe(202);
      expect(ok.json().data).toEqual({ sent: true });
      const second = lastEmailedToken(reg.email, "email-verification");
      expect(second).not.toBe(first);
      expect(
        (await post("/auth/verify-email", { token: first })).statusCode,
      ).toBe(400);

      const tooSoon = await resend();
      expect(tooSoon.statusCode).toBe(429);
      expect(tooSoon.json().errorCode).toBe("RATE_LIMIT_EXCEEDED");

      // Past the cooldown but over the hourly cap.
      const redis = getRedisClient();
      await redis.del(`verify-email:cooldown:${reg.id}`);
      await redis.set(`verify-email:hourly:${reg.id}`, 5, "EX", 3600);
      expect((await resend()).statusCode).toBe(429);
      expect(recordedEmails(reg.email)).toHaveLength(2);

      // The newest link still works; afterwards resend is a conflict.
      expect(
        (await post("/auth/verify-email", { token: second })).statusCode,
      ).toBe(200);
      await redis.del(
        `verify-email:cooldown:${reg.id}`,
        `verify-email:hourly:${reg.id}`,
      );
      const done = await resend();
      expect(done.statusCode).toBe(409);
    });

    it("concurrent uses of one token: exactly one succeeds", async () => {
      const reg = await register();
      const token = lastEmailedToken(reg.email, "email-verification");
      const results = await Promise.all(
        Array.from({ length: 8 }, () => post("/auth/verify-email", { token })),
      );
      expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(results.filter((r) => r.statusCode === 400)).toHaveLength(7);
    });

    it("an unverified patient can sign in but not book until verified", async () => {
      const reg = await register();
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const book = () =>
        post("/bookings", { slotId: slot.id }, bearer(reg.tokens.accessToken));
      const blocked = await book();
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().errorCode).toBe("EMAIL_NOT_VERIFIED");
      expect((await login(reg.email, "Phase9-Start-Pass1")).statusCode).toBe(
        200,
      );

      await post("/auth/verify-email", {
        token: lastEmailedToken(reg.email, "email-verification"),
      });
      expect((await book()).statusCode).toBe(201);
    });
  });

  describe("forgot and reset password", () => {
    it("answers the same for known, unknown and disabled accounts; only a usable account gets mail", async () => {
      const reg = await register();
      const disabled = await data.createPatient({ isActive: false });
      const unknown = `nobody.${uniqueTag()}@test.amrutam.local`;

      const replies = await Promise.all(
        [reg.email, unknown, disabled.email].map((email) =>
          post("/auth/forgot-password", { email }),
        ),
      );
      for (const r of replies) {
        expect(r.statusCode).toBe(202);
        expect({ ...r.json(), correlationId: undefined }).toEqual({
          ...replies[0]!.json(),
          correlationId: undefined,
        });
      }
      expect(recordedEmails(reg.email).map((e) => e.template)).toContain(
        "password-reset",
      );
      expect(recordedEmails(unknown)).toHaveLength(0);
      expect(recordedEmails(disabled.email)).toHaveLength(0);
    });

    it("limits reset emails per address", async () => {
      const email = `limit.${uniqueTag()}@test.amrutam.local`;
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) {
        codes.push((await post("/auth/forgot-password", { email })).statusCode);
      }
      expect(codes).toEqual([202, 202, 202, 202, 202, 429]);
    });

    it("a reset sets the password, ends every session, clears the lockout and verifies the email", async () => {
      const reg = await register();
      await prisma.user.update({
        where: { id: reg.id },
        data: {
          failedLoginAttempts: 5,
          lockedUntil: new Date(Date.now() + 600e3),
        },
      });
      await post("/auth/forgot-password", { email: reg.email });
      const token = lastEmailedToken(reg.email, "password-reset");
      const row = await prisma.userToken.findFirstOrThrow({
        where: { userId: reg.id, purpose: UserTokenPurpose.PASSWORD_RESET },
      });
      expect(
        (row.expiresAt.getTime() - row.createdAt.getTime()) / 60e3,
      ).toBeCloseTo(30, 0);

      const res = await post("/auth/reset-password", {
        token,
        newPassword: "Brand-New-Pass-99",
      });
      expect(res.statusCode).toBe(200);

      expect(
        (await get("/auth/me", bearer(reg.tokens.accessToken))).statusCode,
      ).toBe(401);
      expect(
        (
          await post("/auth/refresh-token", {
            refreshToken: reg.tokens.refreshToken,
          })
        ).statusCode,
      ).toBe(401);
      expect((await login(reg.email, "Phase9-Start-Pass1")).statusCode).toBe(
        401,
      );
      const fresh = await login(reg.email, "Brand-New-Pass-99");
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json().data.user.emailVerified).toBe(true);
      expect(recordedEmails(reg.email).map((e) => e.template)).toContain(
        "password-changed",
      );
      expect(
        (
          await post("/auth/reset-password", {
            token,
            newPassword: "Third-Pass-456",
          })
        ).statusCode,
      ).toBe(400);
    });

    it("a reused password is refused and leaves the link usable", async () => {
      const reg = await register();
      await post("/auth/forgot-password", { email: reg.email });
      const token = lastEmailedToken(reg.email, "password-reset");
      const reused = await post("/auth/reset-password", {
        token,
        newPassword: "Phase9-Start-Pass1",
      });
      expect(reused.statusCode).toBe(400);
      expect(reused.json().errorCode).toBe("PASSWORD_REUSED");
      expect(
        (
          await post("/auth/reset-password", {
            token,
            newPassword: "Different-Pass-77",
          })
        ).statusCode,
      ).toBe(200);
    });

    it("an expired reset link is refused", async () => {
      const reg = await register();
      await post("/auth/forgot-password", { email: reg.email });
      const token = lastEmailedToken(reg.email, "password-reset");
      await prisma.userToken.updateMany({
        where: { userId: reg.id, purpose: UserTokenPurpose.PASSWORD_RESET },
        data: { expiresAt: new Date(Date.now() - 1) },
      });
      const res = await post("/auth/reset-password", {
        token,
        newPassword: "Too-Late-Pass-1",
      });
      expect(res.json().errorCode).toBe("INVALID_OR_EXPIRED_TOKEN");
    });

    it("concurrent resets with one link: exactly one wins", async () => {
      const reg = await register();
      await post("/auth/forgot-password", { email: reg.email });
      const token = lastEmailedToken(reg.email, "password-reset");
      const results = await Promise.all(
        ["Race-Pass-One-1", "Race-Pass-Two-2", "Race-Pass-Three-3"].map((p) =>
          post("/auth/reset-password", { token, newPassword: p }),
        ),
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400, 400]);
      expect(
        await prisma.passwordHistory.count({ where: { userId: reg.id } }),
      ).toBe(2);
    });
  });

  describe("change password", () => {
    async function change(
      user: { tokens: { accessToken: string } },
      body: object,
    ) {
      return post(
        "/auth/change-password",
        body,
        bearer(user.tokens.accessToken),
      );
    }

    it("needs the current password; a wrong one counts towards the lockout", async () => {
      const reg = await register();
      for (let i = 0; i < 5; i++) {
        const res = await change(reg, {
          currentPassword: "wrong-password",
          newPassword: "Never-Used-Pass-1",
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().errorCode).toBe("INVALID_CURRENT_PASSWORD");
      }
      const locked = await change(reg, {
        currentPassword: "Phase9-Start-Pass1",
        newPassword: "Never-Used-Pass-1",
      });
      expect(locked.statusCode).toBe(403);
      expect(locked.json().errorCode).toBe("ACCOUNT_LOCKED");
    });

    it("signs out every other session and returns a fresh one", async () => {
      const reg = await register();
      const other = await login(reg.email, "Phase9-Start-Pass1");
      const res = await change(reg, {
        currentPassword: "Phase9-Start-Pass1",
        newPassword: "Changed-Pass-321",
      });
      expect(res.statusCode).toBe(200);
      const { tokens } = res.json().data;

      expect(
        (await get("/auth/me", bearer(reg.tokens.accessToken))).statusCode,
      ).toBe(401);
      expect(
        (
          await post("/auth/refresh-token", {
            refreshToken: other.json().data.tokens.refreshToken,
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (await get("/auth/me", bearer(tokens.accessToken))).statusCode,
      ).toBe(200);
      expect(
        (
          await post("/auth/refresh-token", {
            refreshToken: tokens.refreshToken,
          })
        ).statusCode,
      ).toBe(200);
      expect((await login(reg.email, "Changed-Pass-321")).statusCode).toBe(200);
    });

    it("an admin keeps an MFA-verified session after changing their password", async () => {
      const { user: admin } = await data.createMfaUser({ role: "ADMIN" });
      const res = await post(
        "/auth/change-password",
        { currentPassword: TEST_PASSWORD, newPassword: "Admin-New-Pass-9" },
        authHeader(admin),
      );
      expect(res.statusCode).toBe(200);
      const fresh = bearer(res.json().data.tokens.accessToken);
      expect((await get("/admin/analytics", fresh)).statusCode).toBe(200);
    });

    it("refuses the last 5 passwords and allows the 6th (decision D9)", async () => {
      const user = await data.createPatient();
      const passwords = [
        "Hist-Pass-0",
        "Hist-Pass-1",
        "Hist-Pass-2",
        "Hist-Pass-3",
        "Hist-Pass-4",
        "Hist-Pass-5",
      ];
      // Six changes through the service: history keeps the newest five.
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(passwords[0]!) },
      });
      for (let i = 1; i < passwords.length; i++) {
        await identityService.changePassword(
          user.id,
          { currentPassword: passwords[i - 1]!, newPassword: passwords[i]! },
          false,
        );
      }
      expect(
        await prisma.passwordHistory.count({ where: { userId: user.id } }),
      ).toBe(5);
      const fresh = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
      });
      const session = {
        tokens: { accessToken: authHeader(fresh).authorization.slice(7) },
      };
      for (const old of passwords.slice(1)) {
        const res = await change(session, {
          currentPassword: "Hist-Pass-5",
          newPassword: old,
        });
        expect(res.json().errorCode, old).toBe("PASSWORD_REUSED");
      }
      // Hist-Pass-0 dropped out of the last five.
      const ok = await change(session, {
        currentPassword: "Hist-Pass-5",
        newPassword: "Hist-Pass-0",
      });
      expect(ok.statusCode).toBe(200);
      // Twelve bcrypt hashes by design: slow on a loaded machine.
    }, 45_000);
  });

  describe("maintenance", () => {
    it("deletes tokens a day after they expired or were used, and nothing newer", async () => {
      const user: User = await data.createPatient();
      const day = 24 * 3600e3;
      const mk = (hash: string, expiresAt: Date, usedAt: Date | null = null) =>
        prisma.userToken.create({
          data: {
            userId: user.id,
            purpose: UserTokenPurpose.PASSWORD_RESET,
            tokenHash: sha256Hex(`${hash}-${uniqueTag()}`),
            expiresAt,
            usedAt,
          },
        });
      const now = Date.now();
      const stale = await mk("stale", new Date(now - 2 * day));
      const usedLongAgo = await mk(
        "used",
        new Date(now - 2 * day + 60e3),
        new Date(now - 2 * day),
      );
      const recent = await mk("recent", new Date(now - 3600e3));
      const live = await mk("live", new Date(now + 3600e3));

      await identityService.cleanupStaleTokens();
      const left = await prisma.userToken.findMany({
        where: { userId: user.id },
        select: { id: true },
      });
      expect(left.map((r) => r.id).sort()).toEqual([recent.id, live.id].sort());
      expect(left.map((r) => r.id)).not.toContain(stale.id);
      expect(left.map((r) => r.id)).not.toContain(usedLongAgo.id);
    });

    it("an auth-state cache entry from an older release is reloaded", async () => {
      const user = await data.createPatient({ emailVerified: true });
      await getRedisClient().set(
        `auth:state:${user.id}`,
        JSON.stringify({ isActive: true, role: "PATIENT", tokenVersion: 0 }),
        "EX",
        30,
      );
      const me = await get("/auth/me", authHeader(user));
      expect(me.statusCode).toBe(200);
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      expect(
        (await post("/bookings", { slotId: slot.id }, authHeader(user)))
          .statusCode,
      ).toBe(201);
    });
  });
});
