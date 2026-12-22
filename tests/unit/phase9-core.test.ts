/** Phase 9 units: rules that need no server. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  peekJobQueue,
  setJobQueue,
  type JobQueue,
} from "../../src/infrastructure/jobs/job-queue.js";
import { refinedEnvironmentSchema } from "../../src/config/environment.js";
import {
  actionLink,
  reuseCandidates,
} from "../../src/modules/auth/identity.service.js";
import { isPlausibleDateOfBirth } from "../../src/modules/patients/patients.schemas.js";
import { missingForSubmission } from "../../src/modules/doctors/verification.service.js";
import {
  approveVerificationSchema,
  createVerificationRequestSchema,
  updateVerificationRequestSchema,
} from "../../src/modules/doctors/verification.schemas.js";
import { toAdminUser } from "../../src/modules/admin/admin.dto.js";
import type { AdminUserRecord } from "../../src/modules/admin/admin-users.service.js";
import { sendEmailNotification } from "../../src/shared/notifications/email-notifier.js";
import { requireVerifiedEmail } from "../../src/shared/middleware/auth.middleware.js";
import { calendarDate } from "../../src/shared/http/response-schemas.js";
import { renderEmail } from "../../src/templates/email/index.js";

describe("password reuse candidates (D9)", () => {
  it("covers the current password and at most five in all", () => {
    expect(reuseCandidates("a", ["a", "b", "c", "d", "e"])).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
    // An account older than the history: the current hash is still covered.
    expect(reuseCandidates("x", [])).toEqual(["x"]);
    expect(reuseCandidates("x", ["a", "b", "c", "d", "e"])).toEqual([
      "x",
      "a",
      "b",
      "c",
      "d",
    ]);
  });
});

describe("date of birth", () => {
  const today = new Date("2026-06-15T12:00:00Z");
  it.each([
    ["2026-06-15", true],
    ["2026-06-16", false],
    ["1896-06-15", true],
    ["1896-06-14", false],
  ])("%s → %s", (value, ok) => {
    expect(isPlausibleDateOfBirth(value, today)).toBe(ok);
  });

  it("is sent as a plain calendar date", () => {
    expect(z.encode(calendarDate, new Date("1990-01-02T00:00:00Z"))).toBe(
      "1990-01-02",
    );
  });
});

describe("verification request rules", () => {
  const complete = {
    registrationCouncil: "Council",
    registrationYear: 2015,
    licenseFileId: "a",
    degreeFileId: "b",
    governmentIdFileId: "c",
  };
  it("lists what is missing", () => {
    expect(missingForSubmission(complete)).toEqual([]);
    expect(
      missingForSubmission({
        ...complete,
        registrationYear: null,
        degreeFileId: null,
      }),
    ).toEqual(["registrationYear", "degreeFileId"]);
  });

  it("bounds the year and allows empty bodies only where they make sense", () => {
    const year = (registrationYear: number) =>
      createVerificationRequestSchema.safeParse({ registrationYear }).success;
    const now = new Date().getUTCFullYear();
    expect([year(1949), year(1950), year(now), year(now + 1)]).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(createVerificationRequestSchema.parse(null)).toEqual({});
    expect(approveVerificationSchema.parse(null)).toEqual({});
    expect(updateVerificationRequestSchema.safeParse({}).success).toBe(false);
    expect(
      createVerificationRequestSchema.safeParse({ status: "APPROVED" }).success,
    ).toBe(false);
  });
});

describe("admin user view", () => {
  it("a lock that has expired reads as unlocked", () => {
    const now = new Date();
    const record = (lockedUntil: Date | null) =>
      ({ lockedUntil, profile: null, doctor: null }) as AdminUserRecord;
    const past = new Date(now.getTime() - 1);
    const future = new Date(now.getTime() + 1000);
    expect(toAdminUser(record(past), now)).toMatchObject({
      locked: false,
      lockedUntil: null,
    });
    expect(toAdminUser(record(future), now)).toMatchObject({
      locked: true,
      lockedUntil: future,
    });
  });
});

describe("email notifications", () => {
  const previous = peekJobQueue();
  afterEach(() => {
    setJobQueue(previous);
    vi.restoreAllMocks();
  });
  const email = {
    to: "a@example.com",
    template: "password-changed" as const,
    vars: { firstName: "Asha", resetUrl: "https://app.example/x" },
    jobId: "t.1",
  };

  it("a queue outage is reported as false, not thrown", async () => {
    setJobQueue({
      enqueue: () => Promise.reject(new Error("redis down")),
      remove: async () => false,
      close: async () => {},
    } as JobQueue);
    await expect(sendEmailNotification(email)).resolves.toBe(false);
  });

  it("a wrong variable is a programming error and throws", async () => {
    await expect(
      sendEmailNotification({
        ...email,
        vars: { ...email.vars, resetUrl: "javascript:alert(1)" },
      }),
    ).rejects.toThrow();
  });

  it("links encode the token, and a reviewer's reason is escaped", () => {
    expect(actionLink("/reset", "a+b/c")).toBe(
      "http://localhost:3000/reset?token=a%2Bb%2Fc",
    );
    const { html } = renderEmail("doctor-verification-rejected", {
      firstName: "Asha",
      reason: "<script>x</script>",
      requestUrl: "https://app.example/v",
    });
    expect(html).not.toContain("<script>");
  });
});

describe("requireVerifiedEmail", () => {
  const run = (user: unknown) =>
    requireVerifiedEmail({ user } as FastifyRequest, {} as FastifyReply);
  it("passes only a verified caller", async () => {
    await expect(run({ emailVerified: true })).resolves.toBeUndefined();
    await expect(run({ emailVerified: false })).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "EMAIL_NOT_VERIFIED",
    });
    await expect(run(undefined)).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe("APP_PUBLIC_URL", () => {
  const parse = (extra: Record<string, string>) =>
    refinedEnvironmentSchema.safeParse({ ...process.env, ...extra });
  it("drops trailing slashes and must be https in production", () => {
    expect(
      parse({ APP_PUBLIC_URL: "https://app.example//" }).data?.APP_PUBLIC_URL,
    ).toBe("https://app.example");
    expect(parse({ APP_PUBLIC_URL: "ftp://app.example" }).success).toBe(false);
    const issues = (url: string) =>
      parse({ NODE_ENV: "production", APP_PUBLIC_URL: url }).error?.issues.map(
        (i) => i.path[0],
      ) ?? [];
    expect(issues("http://app.example")).toContain("APP_PUBLIC_URL");
    expect(issues("https://app.example")).not.toContain("APP_PUBLIC_URL");
  });
});
