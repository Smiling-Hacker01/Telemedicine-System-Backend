/**
 * Phase 2 regression tests: authentication & identity.
 */
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import * as OTPAuth from "otpauth";
import type { User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { generateMfaSecret } from "../../src/shared/security/totp.js";
import {
  authHeader,
  buildTestApp,
  knownBug,
  TEST_PASSWORD,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

function totpFor(secretBase32: string, offsetSteps = 0): string {
  const totp = new OTPAuth.TOTP({
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.generate({ timestamp: Date.now() + offsetSteps * 30_000 });
}

describe("Phase 2 — authentication & identity", () => {
  let app: FastifyInstance;
  const data = new TestData();

  /** Creates a user with MFA fully enabled; returns the plaintext secret + recovery codes. */
  async function createMfaUser(role?: User["role"]) {
    const user = await data.createUser({ role });
    const mfa = generateMfaSecret(user.email);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        mfaEnabled: true,
        mfaSecret: mfa.encryptedSecret,
        mfaRecoveryCodes: mfa.recoveryCodes,
      },
    });
    return { user, secret: mfa.secretBase32, recoveryCodes: mfa.recoveryCodes };
  }

  async function login(email: string, password = TEST_PASSWORD) {
    return app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password },
    });
  }

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  knownBug(
    "QA-01: an MFA challenge ticket cannot be used as a Bearer access token",
    async () => {
      const { user } = await createMfaUser();
      const res = await login(user.email);
      const ticket = res.json().data.mfaTicket as string;
      expect(ticket).toBeTruthy();
      const me = await app.inject({
        method: "GET",
        url: "/api/v1/auth/me",
        headers: { authorization: `Bearer ${ticket}` },
      });
      expect(me.statusCode).toBe(401);
    },
  );

  knownBug(
    "QA-02: public registration cannot create an ADMIN account",
    async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/register",
        payload: {
          email: `esc.${uniqueTag()}@test.amrutam.local`,
          password: TEST_PASSWORD,
          firstName: "E",
          lastName: "S",
          role: "ADMIN",
        },
      });
      if (res.statusCode === 201) data.trackUser(res.json().data.user.id);
      expect(res.statusCode).toBe(400);
    },
  );

  knownBug("QA-09: a deactivated account cannot log in", async () => {
    const user = await data.createPatient({ isActive: false });
    const res = await login(user.email);
    expect(res.statusCode).toBe(403);
  });

  knownBug(
    "QA-10a: a normal access token is not accepted as an MFA ticket for recovery login",
    async () => {
      const { user, recoveryCodes } = await createMfaUser();
      const accessToken = authHeader(user).authorization.slice(
        "Bearer ".length,
      );
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/recovery-login",
        payload: { mfaTicket: accessToken, recoveryCode: recoveryCodes[0] },
      });
      expect(res.statusCode).toBe(401);
    },
  );

  knownBug("QA-10b: recovery codes are not stored in plaintext", async () => {
    const { user, recoveryCodes } = await createMfaUser();
    // Enrol through the real API so storage goes through production code.
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/setup",
      headers: authHeader(user),
    });
    const codes = setup.json().data.recoveryCodes as string[];
    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    for (const code of [...codes, ...recoveryCodes]) {
      expect(stored.mfaRecoveryCodes).not.toContain(code);
    }
  });

  knownBug(
    "QA-10c: a recovery code can be used exactly once, even under concurrent requests",
    async () => {
      // A race only shows up some of the time, so run several rounds:
      // correct code yields exactly one success in EVERY round.
      const { user, recoveryCodes } = await createMfaUser();
      const ticket = (await login(user.email)).json().data.mfaTicket as string;
      const successesPerRound: number[] = [];
      for (const code of recoveryCodes.slice(0, 3)) {
        const attempts = await Promise.all(
          Array.from({ length: 20 }, () =>
            app.inject({
              method: "POST",
              url: "/api/v1/auth/mfa/recovery-login",
              payload: { mfaTicket: ticket, recoveryCode: code },
            }),
          ),
        );
        successesPerRound.push(
          attempts.filter((r) => r.statusCode === 200).length,
        );
      }
      expect(successesPerRound).toEqual([1, 1, 1]);
    },
  );

  knownBug(
    "QA-11: starting MFA setup again does not break the authenticator that is already active",
    async () => {
      const { user, secret } = await createMfaUser();
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/setup",
        headers: authHeader(user),
      });
      const ticket = (await login(user.email)).json().data.mfaTicket as string;
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/login",
        payload: { mfaTicket: ticket, totpToken: totpFor(secret) },
      });
      expect(res.statusCode).toBe(200);
    },
  );

  knownBug(
    "QA-12: after a lockout expires, one wrong password does not lock the account again",
    async () => {
      const user = await data.createPatient();
      await prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: 5,
          lockedUntil: new Date(Date.now() - 60_000),
        },
      });
      const res = await login(user.email, "WrongPassword1!");
      expect(res.statusCode).toBe(401);
      const after = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
      });
      expect(after.lockedUntil).toBeNull();
      expect(after.failedLoginAttempts).toBe(1);
    },
  );

  knownBug(
    "QA-13: an MFA ticket is burned after 5 wrong TOTP codes",
    async () => {
      const { user, secret } = await createMfaUser();
      const ticket = (await login(user.email)).json().data.mfaTicket as string;
      for (let i = 0; i < 5; i++) {
        await app.inject({
          method: "POST",
          url: "/api/v1/auth/mfa/login",
          payload: { mfaTicket: ticket, totpToken: "000000" },
        });
      }
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/login",
        payload: { mfaTicket: ticket, totpToken: totpFor(secret) },
      });
      expect(res.statusCode).toBe(401);
    },
  );

  knownBug(
    "QA-40: a refresh token cannot be reused after it has been rotated",
    async () => {
      const user = await data.createPatient();
      const first = (await login(user.email)).json().data.tokens
        .refreshToken as string;
      // jsonwebtoken has 1 s resolution; wait so the rotated token differs.
      await new Promise((r) => setTimeout(r, 1100));
      const rotated = await app.inject({
        method: "POST",
        url: "/api/v1/auth/refresh-token",
        payload: { refreshToken: first },
      });
      expect(rotated.statusCode).toBe(200);
      const reuse = await app.inject({
        method: "POST",
        url: "/api/v1/auth/refresh-token",
        payload: { refreshToken: first },
      });
      expect(reuse.statusCode).toBe(401);
    },
  );

  knownBug(
    "QA-51a: a user deactivated after login loses access immediately",
    async () => {
      const user = await data.createPatient();
      const headers = authHeader(user);
      await prisma.user.update({
        where: { id: user.id },
        data: { isActive: false },
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/auth/me",
        headers,
      });
      expect(res.statusCode).toBe(401);
    },
  );

  knownBug("QA-51b: admin routes require an MFA-verified session", async () => {
    const admin = await data.createAdmin();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/analytics",
      headers: authHeader(admin, { mfaVerified: false }),
    });
    expect(res.statusCode).toBe(403);
  });
});
