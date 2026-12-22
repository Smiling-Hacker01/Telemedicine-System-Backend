/**
 * Phase 8 units: content sniffing, upload request rules, email templates,
 * phone numbers, download headers, the clock, Sentry scrubbing, job
 * handlers and the inline job queue.
 */
import { describe, expect, it } from "vitest";
import { ZodError, z } from "zod";
import type { ErrorEvent } from "@sentry/node";
import { sniffContentType } from "../../src/modules/files/magic-bytes.js";
import { createUploadSchema } from "../../src/modules/files/files.schemas.js";
import {
  FILE_PURPOSES,
  UPLOADABLE_CONTENT_TYPES,
} from "../../src/modules/files/files.purposes.js";
import { toFileDto, fileSchema } from "../../src/modules/files/files.dto.js";
import {
  EMAIL_TEMPLATE_NAMES,
  emailSubject,
  renderEmail,
} from "../../src/templates/email/index.js";
import { escapeHtml, formatWhen } from "../../src/templates/email/layout.js";
import { normalizePhone } from "../../src/infrastructure/sms/sms-sender.js";
import { contentDisposition } from "../../src/infrastructure/storage/object-storage.js";
import { FixedClock, systemClock } from "../../src/shared/time/clock.js";
import { scrubEvent } from "../../src/infrastructure/observability/sentry.js";
import {
  createJobHandlers,
  PermanentJobError,
} from "../../src/infrastructure/jobs/handlers.js";
import {
  bullPrefix,
  defaultJobOptions,
  InlineJobQueue,
} from "../../src/infrastructure/jobs/job-queue.js";
import {
  JOB_ID_PATTERN,
  JOB_NAMES,
  isJobName,
} from "../../src/infrastructure/jobs/definitions.js";
import {
  MemoryMailer,
  type Mailer,
} from "../../src/infrastructure/email/mailer.js";
import { TooManyRequestsError } from "../../src/shared/errors/app-error.js";
import { REDACTED } from "../../src/shared/security/redact.js";

const bytes = (...b: number[]) => Buffer.from(b);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46);
const PDF = Buffer.from("%PDF-1.7\n%\xe2\xe3", "latin1");
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  bytes(0x24, 0, 0, 0),
  Buffer.from("WEBPVP8 "),
]);

describe("content sniffing", () => {
  it("recognises each accepted type by its bytes", () => {
    expect(sniffContentType(PDF)).toBe("application/pdf");
    expect(sniffContentType(PNG)).toBe("image/png");
    expect(sniffContentType(JPEG)).toBe("image/jpeg");
    expect(sniffContentType(WEBP)).toBe("image/webp");
  });

  it("returns null for anything else, short or empty input", () => {
    expect(sniffContentType(Buffer.alloc(0))).toBeNull();
    expect(sniffContentType(Buffer.from("%PDF"))).toBeNull(); // one byte short
    expect(sniffContentType(PNG.subarray(0, 7))).toBeNull();
    expect(sniffContentType(bytes(0xff, 0xd8))).toBeNull();
    expect(sniffContentType(Buffer.from("<html><script>"))).toBeNull();
    expect(sniffContentType(Buffer.from("MZ\x90\x00", "latin1"))).toBeNull();
    // RIFF but a WAV file, not WebP.
    const wav = Buffer.concat([
      Buffer.from("RIFF"),
      bytes(0, 0, 0, 0),
      Buffer.from("WAVE"),
    ]);
    expect(sniffContentType(wav)).toBeNull();
  });

  it("only sniffs types some purpose accepts", () => {
    for (const t of UPLOADABLE_CONTENT_TYPES) {
      expect([
        "application/pdf",
        "image/png",
        "image/jpeg",
        "image/webp",
      ]).toContain(t);
    }
  });
});

describe("upload request", () => {
  const valid = {
    purpose: "doctor-verification",
    filename: "licence.pdf",
    contentType: "application/pdf",
    sizeBytes: 1024,
  };

  it("accepts a valid request and trims the filename", () => {
    expect(
      createUploadSchema.parse({ ...valid, filename: "  licence.pdf " })
        .filename,
    ).toBe("licence.pdf");
    expect(
      createUploadSchema.parse({ ...valid, filename: "पर्चा रिपोर्ट.pdf" })
        .filename,
    ).toBe("पर्चा रिपोर्ट.pdf");
  });

  it.each([
    ["a path", "../etc/passwd"],
    ["a Windows path", "C:\\x\\y.pdf"],
    ["a control character", "a\u0000b.pdf"],
    ["a newline (header injection)", "a\r\nX-Evil: 1.pdf"],
    ["DEL", "a\u007f.pdf"],
    ["dot", "."],
    ["dot dot", ".."],
    ["empty", "   "],
    ["too long", `${"a".repeat(197)}.pdf`],
  ])("rejects a filename with %s", (_label, filename) => {
    expect(createUploadSchema.safeParse({ ...valid, filename }).success).toBe(
      false,
    );
  });

  it.each([
    ["an unknown purpose", { purpose: "avatar" }],
    ["an unsupported type", { contentType: "text/html" }],
    ["svg (script-capable)", { contentType: "image/svg+xml" }],
    ["zero bytes", { sizeBytes: 0 }],
    ["fractional bytes", { sizeBytes: 1.5 }],
    ["a string size", { sizeBytes: "100" }],
    ["an unknown key", { ownerId: "x" }],
  ])("rejects %s", (_label, patch) => {
    expect(createUploadSchema.safeParse({ ...valid, ...patch }).success).toBe(
      false,
    );
  });

  it("purposes are limited in size and role", () => {
    expect(FILE_PURPOSES["doctor-verification"].roles).toEqual(["DOCTOR"]);
    expect(FILE_PURPOSES["consultation-attachment"].roles).toEqual([
      "PATIENT",
      "DOCTOR",
    ]);
    expect(FILE_PURPOSES["doctor-verification"].maxBytes).toBe(
      10 * 1024 * 1024,
    );
    expect(FILE_PURPOSES["doctor-verification"].contentTypes).not.toContain(
      "image/webp",
    );
  });

  it("the file DTO never exposes the storage key or owner", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    const dto = z.encode(
      fileSchema,
      toFileDto({
        id: "f",
        ownerId: "owner",
        purpose: "doctor-verification",
        objectKey: "doctor-verification/f",
        filename: "a.pdf",
        contentType: "application/pdf",
        maxBytes: 10,
        sizeBytes: null,
        status: "PENDING",
        rejectionReason: null,
        expiresAt: now,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      }),
    );
    expect(dto).not.toHaveProperty("objectKey");
    expect(dto).not.toHaveProperty("ownerId");
    expect(dto.expiresAt).toBe("2030-01-01T00:00:00.000Z");
  });
});

describe("email templates", () => {
  const startsAt = new Date("2030-01-15T03:30:00Z"); // 09:00 IST
  const vars = {
    "email-verification": {
      firstName: "Asha",
      verifyUrl: "https://app.example/verify?t=abc",
      expiresInHours: 24,
    },
    "password-reset": {
      firstName: "Asha",
      resetUrl: "https://app.example/reset?t=abc",
      expiresInMinutes: 30,
    },
    "booking-confirmed": {
      firstName: "Asha",
      doctorName: "Dr. Vaidya",
      bookingReference: "AMR-123",
      startsAt,
      timeZone: "Asia/Kolkata",
      manageUrl: "https://app.example/bookings/1",
    },
    "booking-cancelled": {
      firstName: "Asha",
      bookingReference: "AMR-123",
      startsAt,
      timeZone: "Asia/Kolkata",
      refundPending: true,
    },
    "booking-rescheduled": {
      firstName: "Asha",
      doctorName: "Dr. Vaidya",
      bookingReference: "AMR-123",
      startsAt,
      timeZone: "Asia/Kolkata",
      manageUrl: "https://app.example/bookings/1",
    },
    "payment-receipt": {
      firstName: "Asha",
      bookingReference: "AMR-123",
      amount: "750.00",
      currency: "INR",
      paidAt: startsAt,
      timeZone: "Asia/Kolkata",
      manageUrl: "https://app.example/bookings/1",
    },
    "consultation-reminder": {
      firstName: "Asha",
      withName: "Dr. Vaidya",
      startsAt,
      timeZone: "Asia/Kolkata",
      lead: "1h",
      joinUrl: "https://app.example/consultations/1",
    },
    "password-changed": {
      firstName: "Asha",
      resetUrl: "https://app.example/forgot-password",
    },
    "doctor-verification-approved": {
      firstName: "Asha",
      profileUrl: "https://app.example/doctor/profile",
    },
    "doctor-verification-rejected": {
      firstName: "Asha",
      reason: "The licence scan is unreadable",
      requestUrl: "https://app.example/doctor/verification",
    },
    "doctor-verification-revoked": {
      firstName: "Asha",
      reason: "Registration lapsed",
      requestUrl: "https://app.example/doctor/verification",
    },
  } as const;

  it("renders every template with all its variables, in HTML and text", () => {
    expect([...EMAIL_TEMPLATE_NAMES].sort()).toEqual(Object.keys(vars).sort());
    for (const name of EMAIL_TEMPLATE_NAMES) {
      const out = renderEmail(name, vars[name] as never);
      expect(out.subject).toBe(emailSubject(name));
      for (const [key, value] of Object.entries(vars[name])) {
        if (
          key === "startsAt" ||
          key === "paidAt" ||
          // Shown as words ("in about an hour"), checked in phase13-core.
          key === "lead" ||
          key === "timeZone" ||
          typeof value === "boolean"
        )
          continue;
        const text = String(value);
        expect(out.text, `${name}.${key} in text`).toContain(text);
        expect(out.html, `${name}.${key} in html`).toContain(escapeHtml(text));
      }
      expect(out.html.startsWith("<!DOCTYPE html>")).toBe(true);
    }
  });

  it("shows times in the given zone", () => {
    const out = renderEmail("booking-confirmed", vars["booking-confirmed"]);
    expect(out.text).toContain(formatWhen(startsAt, "Asia/Kolkata"));
    expect(formatWhen(startsAt, "Asia/Kolkata")).toMatch(/9:00\s?am/i);
  });

  it("accepts ISO timestamps from job payloads, not other strings or null", () => {
    const base = vars["booking-cancelled"];
    const iso = renderEmail("booking-cancelled", {
      ...base,
      startsAt: startsAt.toISOString() as never,
    });
    expect(iso.text).toBe(renderEmail("booking-cancelled", base).text);
    for (const bad of ["tomorrow", "", null, 0]) {
      expect(() =>
        renderEmail("booking-cancelled", { ...base, startsAt: bad as never }),
      ).toThrow(ZodError);
    }
  });

  it("escapes variables in HTML", () => {
    const out = renderEmail("password-reset", {
      ...vars["password-reset"],
      firstName: `<script>alert("x")</script>&'`,
    });
    expect(out.html).not.toContain("<script>");
    expect(out.html).toContain(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;",
    );
  });

  it("subjects are fixed and carry no variable", () => {
    for (const name of EMAIL_TEMPLATE_NAMES) {
      const out = renderEmail(name, vars[name] as never);
      for (const value of Object.values(vars[name])) {
        if (typeof value === "string") expect(out.subject).not.toContain(value);
      }
    }
  });

  it("refuses missing, unknown or unsafe variables", () => {
    const { firstName: _omit, ...missing } = vars["email-verification"];
    expect(() => renderEmail("email-verification", missing as never)).toThrow(
      ZodError,
    );
    expect(() =>
      renderEmail("email-verification", {
        ...vars["email-verification"],
        extra: 1,
      } as never),
    ).toThrow(ZodError);
    expect(() =>
      renderEmail("email-verification", {
        ...vars["email-verification"],
        verifyUrl: "javascript:alert(1)",
      }),
    ).toThrow(ZodError);
    expect(() =>
      renderEmail("booking-cancelled", {
        ...vars["booking-cancelled"],
        timeZone: "Mars/Base",
      }),
    ).toThrow(ZodError);
  });
});

describe("phone numbers", () => {
  it.each([
    ["9876543210", "+919876543210"],
    ["98765 43210", "+919876543210"],
    ["(987) 654-3210", "+919876543210"],
    ["+91 98765-43210", "+919876543210"],
    ["+14155550123", "+14155550123"],
  ])("normalises %s", (raw, e164) => {
    expect(normalizePhone(raw)).toBe(e164);
  });

  it.each([
    "",
    "12345",
    "5876543210",
    "0987654321",
    "+0123456789",
    "+1234567890123456",
    "98765abc10",
    "+91 98765 4321O",
  ])("rejects %j", (raw) => {
    expect(() => normalizePhone(raw)).toThrow(/E\.164/);
  });
});

describe("download headers", () => {
  it("gives an ASCII fallback and the exact UTF-8 name", () => {
    expect(contentDisposition("report.pdf")).toBe(
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );
    const h = contentDisposition(`रिपोर्ट "final".pdf`);
    expect(h).toMatch(
      /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/,
    );
    expect(h).not.toMatch(/filename="[^"]*"[^;]*"/); // no quote breaks out
    expect(decodeURIComponent(h.split("UTF-8''")[1]!)).toBe(
      `रिपोर्ट "final".pdf`,
    );
  });
});

describe("clock", () => {
  it("a fixed clock moves only when told", () => {
    const clock = new FixedClock("2030-01-01T00:00:00Z");
    expect(clock.now().toISOString()).toBe("2030-01-01T00:00:00.000Z");
    clock.advance(90_000);
    expect(clock.now().toISOString()).toBe("2030-01-01T00:01:30.000Z");
    clock.set(0);
    expect(clock.now().getTime()).toBe(0);
    const a = clock.now();
    a.setTime(5);
    expect(clock.now().getTime()).toBe(0); // copies, not the internal state
  });

  it("the system clock is the real time", () => {
    expect(Math.abs(systemClock.now().getTime() - Date.now())).toBeLessThan(
      1000,
    );
  });
});

describe("Sentry scrubbing", () => {
  it("keeps only the user id, safe headers and the URL path", () => {
    const event = scrubEvent({
      type: undefined,
      user: { id: "u1", email: "a@b.c", ip_address: "1.2.3.4", username: "x" },
      request: {
        method: "POST",
        url: "https://api/x/reset?token=secret",
        headers: { authorization: "Bearer t", cookie: "c", "user-agent": "ua" },
        data: { diagnosis: "x" },
        query_string: "token=secret",
        cookies: { sid: "s" },
      },
    } as ErrorEvent);
    expect(event.user).toEqual({ id: "u1" });
    expect(event.request).toEqual({
      method: "POST",
      url: "https://api/x/reset",
      headers: { "user-agent": "ua" },
    });
    expect(JSON.stringify(event)).not.toMatch(/secret|Bearer|diagnosis|a@b\.c/);
  });

  it("drops a user with no id", () => {
    expect(
      scrubEvent({ type: undefined, user: { email: "a@b.c" } } as ErrorEvent)
        .user,
    ).toBeUndefined();
  });

  it("redacts extras, contexts and breadcrumbs, and cuts messages to one line", () => {
    const event = scrubEvent({
      type: undefined,
      message:
        "Invalid `prisma.x.create()` invocation:\n{ data: { diagnosis: 'flu' } }",
      extra: { password: "p", ok: 1 },
      contexts: { job: { refreshToken: "t", name: "email.send" } },
      exception: {
        values: [
          {
            type: "PrismaClientValidationError",
            value: "Invalid call:\n  notes: 'PHI'",
          },
        ],
      },
      breadcrumbs: [
        { message: `x${"y".repeat(600)}`, data: { otp: "123456", n: 1 } },
      ],
    } as ErrorEvent);
    expect(event.message).toBe("Invalid `prisma.x.create()` invocation:");
    expect(event.extra).toEqual({ password: REDACTED, ok: 1 });
    expect(event.contexts).toEqual({
      job: { refreshToken: REDACTED, name: "email.send" },
    });
    expect(event.exception!.values![0]!.value).toBe("Invalid call:");
    expect(event.breadcrumbs![0]!.data).toEqual({ otp: REDACTED, n: 1 });
    expect(event.breadcrumbs![0]!.message!.length).toBeLessThanOrEqual(501);
  });
});

describe("job handlers", () => {
  const noop = async () => ({ ok: true });
  const handlers = (
    overrides: {
      mailer?: Mailer;
      sms?: { send: () => Promise<{ id: string }> };
    } = {},
  ) =>
    createJobHandlers({
      mailer: overrides.mailer ?? new MemoryMailer(),
      sms: overrides.sms ?? { send: async () => ({ id: "sms-1" }) },
      runBookingMaintenance: noop,
      cleanupExpiredUploads: noop,
      cleanupStaleTokens: noop,
      generateSlots: noop,
      closeVideoRoom: noop,
      submitRefund: noop,
      issueInvoice: noop,
      sweepPayments: noop,
      dispatchNotification: noop,
      sweepNotifications: noop,
    });
  const email = {
    to: "asha@example.com",
    template: "password-reset",
    vars: {
      firstName: "Asha",
      resetUrl: "https://app.example/r",
      expiresInMinutes: 30,
    },
  };

  it("has a handler for every job", () => {
    expect(Object.keys(handlers()).sort()).toEqual([...JOB_NAMES].sort());
    expect(isJobName("email.send")).toBe(true);
    expect(isJobName("constructor")).toBe(false);
    expect(isJobName("toString")).toBe(false);
  });

  it("sends a rendered email", async () => {
    const mailer = new MemoryMailer();
    await handlers({ mailer })["email.send"](email);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      to: "asha@example.com",
      subject: "Reset your password",
    });
  });

  it("a bad payload or bad template variables fail permanently", async () => {
    const h = handlers();
    await expect(
      h["email.send"]({ ...email, to: "not-an-email" }),
    ).rejects.toBeInstanceOf(PermanentJobError);
    await expect(
      h["email.send"]({ ...email, template: "nope" }),
    ).rejects.toBeInstanceOf(PermanentJobError);
    await expect(
      h["email.send"]({ ...email, vars: {} }),
    ).rejects.toBeInstanceOf(PermanentJobError);
    await expect(h["sms.send"]({ to: "x" })).rejects.toBeInstanceOf(
      PermanentJobError,
    );
    await expect(h["files.cleanup"]({ extra: true })).rejects.toBeInstanceOf(
      PermanentJobError,
    );
    await expect(h["bookings.maintenance"](null)).rejects.toBeInstanceOf(
      PermanentJobError,
    );
  });

  it("an SMTP failure is retryable; an SMS refusal (4xx) is not", async () => {
    const failing: Mailer = {
      send: async () => Promise.reject(new Error("ECONNREFUSED")),
    };
    const sendEmail = handlers({ mailer: failing })["email.send"];
    const err = (await sendEmail(email).catch((e) => e)) as Error;
    expect(err).not.toBeInstanceOf(PermanentJobError);
    expect(err.message).toBe("ECONNREFUSED");

    const limited = {
      send: async () => Promise.reject(new TooManyRequestsError()),
    };
    await expect(
      handlers({ sms: limited })["sms.send"]({
        to: "+919876543210",
        body: "hi",
      }),
    ).rejects.toBeInstanceOf(PermanentJobError);
    const down = { send: async () => Promise.reject(new Error("redis down")) };
    const sendSms = handlers({ sms: down })["sms.send"];
    const e2 = await sendSms({ to: "+919876543210", body: "hi" }).catch(
      (e) => e,
    );
    expect(e2).not.toBeInstanceOf(PermanentJobError);
  });
});

describe("inline job queue", () => {
  const flaky = (failures: number) => {
    let calls = 0;
    const mailer: Mailer = {
      send: async () => {
        calls += 1;
        if (calls <= failures) throw new Error(`smtp down ${calls}`);
        return { messageId: `m${calls}` };
      },
    };
    return {
      queue: new InlineJobQueue(
        createJobHandlers({
          mailer,
          sms: { send: async () => ({ id: "s" }) },
          runBookingMaintenance: async () => 0,
          cleanupExpiredUploads: async () => 0,
          cleanupStaleTokens: async () => 0,
          generateSlots: async () => 0,
          closeVideoRoom: async () => 0,
          submitRefund: async () => 0,
          issueInvoice: async () => 0,
          sweepPayments: async () => 0,
          dispatchNotification: async () => 0,
          sweepNotifications: async () => 0,
        }),
        3,
      ),
      calls: () => calls,
    };
  };
  const payload = {
    to: "asha@example.com",
    template: "password-reset" as const,
    vars: {
      firstName: "Asha",
      resetUrl: "https://app.example/r",
      expiresInMinutes: 30,
    },
  };

  it("retries until the job succeeds", async () => {
    const { queue, calls } = flaky(2);
    await queue.enqueue("email.send", payload);
    expect(calls()).toBe(3);
    expect(queue.completed[0]).toMatchObject({
      attempts: 3,
      result: { messageId: "m3" },
    });
    expect(queue.deadLetters).toEqual([]);
  });

  it("dead-letters a job that never succeeds, after max attempts", async () => {
    const { queue, calls } = flaky(99);
    await queue.enqueue("email.send", payload);
    expect(calls()).toBe(3);
    expect(queue.deadLetters[0]).toMatchObject({
      attempts: 3,
      error: "smtp down 3",
    });
  });

  it("does not retry a permanent failure", async () => {
    const { queue, calls } = flaky(0);
    await queue.enqueue("email.send", {
      ...payload,
      vars: { ...payload.vars, expiresInMinutes: -1 },
    });
    expect(calls()).toBe(0);
    expect(queue.deadLetters[0]!.attempts).toBe(1);
  });

  it("runs a job id once", async () => {
    const { queue, calls } = flaky(0);
    await queue.enqueue("email.send", payload, { jobId: "reset.u1.t1" });
    await queue.enqueue("email.send", payload, { jobId: "reset.u1.t1" });
    expect(calls()).toBe(1);
  });

  it("refuses bad ids, delays and payloads at enqueue time", async () => {
    const { queue } = flaky(0);
    await expect(
      queue.enqueue("email.send", payload, { jobId: "a:b" }),
    ).rejects.toThrow(/job id/);
    await expect(
      queue.enqueue("email.send", payload, { jobId: "" }),
    ).rejects.toThrow(/job id/);
    await expect(
      queue.enqueue("email.send", payload, { delayMs: -1 }),
    ).rejects.toThrow(/delay/);
    await expect(
      queue.enqueue("email.send", payload, { delayMs: 1.5 }),
    ).rejects.toThrow(/delay/);
    await expect(
      queue.enqueue("email.send", { ...payload, to: "x" }),
    ).rejects.toThrow(ZodError);
    expect(JOB_ID_PATTERN.test("verify-email.123e4567.abc_1")).toBe(true);
    expect(JOB_ID_PATTERN.test("a".repeat(201))).toBe(false);
  });

  it("job options retry with exponential backoff and bounded retention", () => {
    expect(defaultJobOptions(4)).toMatchObject({
      attempts: 4,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });
    expect(bullPrefix("amrutam:")).toBe("amrutam:bull");
    expect(bullPrefix("amrutam:test::")).toBe("amrutam:test:bull");
    expect(bullPrefix("plain")).toBe("plain:bull");
  });
});
