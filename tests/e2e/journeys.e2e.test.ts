/**
 * End-to-end journeys (plan Section 5). Each journey uses only the public HTTP
 * API. They are filled in as the phases that enable them land, and must stay
 * green from then on.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  buildTestApp,
  TestData,
  totpFor,
  uniqueTag,
} from "../helpers/index.js";

describe("E2E journeys", () => {
  let app: FastifyInstance;
  const data = new TestData();

  const call = (
    method: "GET" | "POST",
    url: string,
    opts: { payload?: unknown; token?: string } = {},
  ) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      payload: opts.payload as object | undefined,
      headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    });

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  it.todo(
    "J1 patient happy path: register → search → book → pay (sandbox) → consult → prescription → read with signatureValid",
  );
  it.todo(
    "J2 cancel and rebook: book → pay → cancel → refund pending → refund processed → second patient books the same slot",
  );
  it.todo(
    "J3 abandoned payment: book → no payment → hold expires (fake clock) → slot free → rebook",
  );
  it.todo(
    "J4 doctor onboarding: register → verify email → profile → submit credentials → admin approves → badge → visible in search",
  );

  it("J5 MFA lifecycle: enable → logout → ticket rejected as Bearer → TOTP login → recovery login → code reuse rejected → refresh rotation → reuse detection", async () => {
    const email = `j5.${uniqueTag()}@test.amrutam.local`;
    const password = "J5-Journey-Pass1";

    // Register and enable MFA.
    const reg = await call("POST", "/auth/register", {
      payload: { email, password, firstName: "Jay", lastName: "Five" },
    });
    expect(reg.statusCode).toBe(201);
    data.trackUser(reg.json().data.user.id);
    const first = reg.json().data.tokens;

    const setup = await call("POST", "/auth/mfa/setup", {
      token: first.accessToken,
    });
    expect(setup.statusCode).toBe(200);
    const secret = setup.json().data.secret as string;
    const verify = await call("POST", "/auth/mfa/verify", {
      token: first.accessToken,
      payload: { token: totpFor(secret) },
    });
    expect(verify.statusCode).toBe(200);
    const recoveryCodes = verify.json().data.recoveryCodes as string[];

    // Log out of every session.
    expect(
      (await call("POST", "/auth/logout-all", { token: first.accessToken }))
        .statusCode,
    ).toBe(204);
    expect(
      (await call("GET", "/auth/me", { token: first.accessToken })).statusCode,
    ).toBe(401);

    // Password step gives only a ticket, which is not an access token.
    const pw = await call("POST", "/auth/login", {
      payload: { email, password },
    });
    expect(pw.json().data.mfaRequired).toBe(true);
    const ticket = pw.json().data.mfaTicket as string;
    expect((await call("GET", "/auth/me", { token: ticket })).statusCode).toBe(
      401,
    );

    // TOTP login.
    const totpLogin = await call("POST", "/auth/mfa/login", {
      payload: { mfaTicket: ticket, totpToken: totpFor(secret) },
    });
    expect(totpLogin.statusCode).toBe(200);
    expect(
      (
        await call("GET", "/auth/me", {
          token: totpLogin.json().data.tokens.accessToken,
        })
      ).statusCode,
    ).toBe(200);

    // Recovery-code login, then the same code is rejected.
    const ticket2 = (
      await call("POST", "/auth/login", { payload: { email, password } })
    ).json().data.mfaTicket;
    const recovery = await call("POST", "/auth/mfa/recovery-login", {
      payload: { mfaTicket: ticket2, recoveryCode: recoveryCodes[0] },
    });
    expect(recovery.statusCode).toBe(200);
    const ticket3 = (
      await call("POST", "/auth/login", { payload: { email, password } })
    ).json().data.mfaTicket;
    const reused = await call("POST", "/auth/mfa/recovery-login", {
      payload: { mfaTicket: ticket3, recoveryCode: recoveryCodes[0] },
    });
    expect(reused.statusCode).toBe(401);

    // Refresh rotation, then reuse of the old token kills the family.
    const r0 = recovery.json().data.tokens.refreshToken as string;
    const rotated = await call("POST", "/auth/refresh-token", {
      payload: { refreshToken: r0 },
    });
    expect(rotated.statusCode).toBe(200);
    const r1 = rotated.json().data.tokens.refreshToken as string;
    expect(
      (
        await call("POST", "/auth/refresh-token", {
          payload: { refreshToken: r0 },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await call("POST", "/auth/refresh-token", {
          payload: { refreshToken: r1 },
        })
      ).statusCode,
    ).toBe(401);
  });

  it.todo(
    "J6 attacker suite: self-register ADMIN, ticket as Bearer, cross-patient reads, webhook replay, cross-user idempotency key",
  );
});
