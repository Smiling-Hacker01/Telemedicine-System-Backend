import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { UserRole } from "@prisma/client";
import { durationToSeconds, env } from "../../src/config/environment.js";
import {
  InvalidTokenError,
  generateRefreshToken,
  refreshTokenExpiry,
  sha256Hex,
  signAccessToken,
  signMfaTicket,
  verifyAccessToken,
  verifyMfaTicket,
} from "../../src/shared/security/tokens.js";
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
} from "../../src/shared/security/recovery-codes.js";

const claims = {
  userId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  email: "a@b.co",
  role: UserRole.PATIENT,
  mfaVerified: true,
  tokenVersion: 3,
};

describe("access tokens", () => {
  it("round-trips the claims", () => {
    expect(verifyAccessToken(signAccessToken(claims))).toEqual(claims);
  });

  it("carries typ, aud, iss and sub", () => {
    const decoded = jwt.decode(signAccessToken(claims)) as jwt.JwtPayload;
    expect(decoded).toMatchObject({
      typ: "access",
      aud: "amrutam-api",
      iss: "amrutam-auth",
      sub: claims.userId,
      ver: 3,
    });
  });

  it("rejects an MFA ticket, a tampered token and an expired token", () => {
    expect(() => verifyAccessToken(signMfaTicket(claims.userId))).toThrow(
      InvalidTokenError,
    );
    const token = signAccessToken(claims);
    const [h, p, s] = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(p!, "base64url").toString()),
        role: "ADMIN",
      }),
    ).toString("base64url");
    expect(() => verifyAccessToken(`${h}.${tamperedPayload}.${s}`)).toThrow(
      InvalidTokenError,
    );
    try {
      verifyAccessToken(signAccessToken(claims, -1));
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidTokenError);
      expect((err as InvalidTokenError).expired).toBe(true);
    }
  });

  it("rejects a token without a numeric version", () => {
    const token = jwt.sign(
      { typ: "access", email: "a@b.co", role: "PATIENT" },
      env.JWT_ACCESS_SECRET,
      {
        subject: claims.userId,
        audience: "amrutam-api",
        issuer: "amrutam-auth",
        expiresIn: 60,
      },
    );
    expect(() => verifyAccessToken(token)).toThrow(InvalidTokenError);
  });
});

describe("MFA tickets", () => {
  it("round-trips and has a unique id per ticket", () => {
    const a = verifyMfaTicket(signMfaTicket(claims.userId));
    const b = verifyMfaTicket(signMfaTicket(claims.userId));
    expect(a.userId).toBe(claims.userId);
    expect(a.ticketId).not.toBe(b.ticketId);
  });

  it("rejects an access token and garbage", () => {
    expect(() => verifyMfaTicket(signAccessToken(claims))).toThrow(
      InvalidTokenError,
    );
    expect(() => verifyMfaTicket("not.a.jwt")).toThrow(InvalidTokenError);
  });

  it("expires after 5 minutes", () => {
    const decoded = jwt.decode(signMfaTicket(claims.userId)) as jwt.JwtPayload;
    expect(decoded.exp! - decoded.iat!).toBe(300);
  });
});

describe("refresh tokens", () => {
  it("are 256-bit random, base64url, and hashed with SHA-256", () => {
    const a = generateRefreshToken();
    const b = generateRefreshToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.tokenHash).toBe(sha256Hex(a.token));
    expect(a.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("expire after JWT_REFRESH_EXPIRY", () => {
    const from = new Date("2026-01-01T00:00:00Z");
    expect(refreshTokenExpiry(from).getTime() - from.getTime()).toBe(
      durationToSeconds(env.JWT_REFRESH_EXPIRY) * 1000,
    );
  });
});

describe("durationToSeconds", () => {
  it.each([
    ["30s", 30],
    ["15m", 900],
    ["12h", 43_200],
    ["7d", 604_800],
  ])("%s = %i seconds", (input, expected) => {
    expect(durationToSeconds(input)).toBe(expected);
  });
});

describe("recovery codes", () => {
  it("generates unique XXXXX-XXXXX codes from an unambiguous alphabet", () => {
    const { codes, hashes } = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(
        /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{5}-[0-9ABCDEFGHJKMNPQRSTVWXYZ]{5}$/,
      );
    }
    expect(hashes).toEqual(codes.map(hashRecoveryCode));
  });

  it("normalises case, spaces and dashes before hashing", () => {
    expect(normalizeRecoveryCode(" ab12c-de34f ")).toBe("AB12CDE34F");
    expect(hashRecoveryCode("ab12c-de34f")).toBe(
      hashRecoveryCode("AB12CDE34F"),
    );
    expect(hashRecoveryCode("AB12CDE34F")).not.toBe(
      hashRecoveryCode("AB12CDE34G"),
    );
  });

  it("matches the digest the SQL data migration produces", () => {
    // encode(sha256(convert_to('AB12CD34','UTF8')),'hex') in Postgres
    expect(hashRecoveryCode("ab12-cd34")).toBe(
      "668c072603bbc3a89b6e2a67f878e29dbe33c020984d4928eda299e7cebe0adb",
    );
  });
});
