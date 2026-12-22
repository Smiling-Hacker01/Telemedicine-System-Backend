/**
 * Phase 13 pure logic: CSV escaping, time buckets, review rules, the
 * notification events and their job ids, reminder planning, preferences,
 * and the new email templates.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bucketCount,
  MAX_BUCKETS,
  timeSeriesQuerySchema,
} from "../../src/shared/analytics/time-series.js";
import {
  AUDIT_CSV_COLUMNS,
  auditExportQuerySchema,
  csvCell,
} from "../../src/modules/admin/insight.service.js";
import {
  authorName,
  editableUntil,
  REVIEW_EDIT_DAYS,
  toMyReview,
  toPublicReview,
} from "../../src/modules/reviews/reviews.dto.js";
import {
  createReviewSchema,
  hideReviewSchema,
  updateReviewSchema,
} from "../../src/modules/reviews/reviews.schemas.js";
import {
  notificationEventSchema,
  notificationJobId,
  REMINDER_LEADS,
  reminderJobId,
  type NotificationEvent,
} from "../../src/shared/notifications/events.js";
import {
  JOB_ID_PATTERN,
  JOB_PAYLOADS,
} from "../../src/infrastructure/jobs/definitions.js";
import {
  createJobHandlers,
  PermanentJobError,
} from "../../src/infrastructure/jobs/handlers.js";
import {
  peekJobQueue,
  setJobQueue,
  type JobQueue,
} from "../../src/infrastructure/jobs/job-queue.js";
import { MemoryMailer } from "../../src/infrastructure/email/mailer.js";
import {
  DEFAULT_PREFERENCES,
  NotificationsService,
  preferencesOf,
  REMINDER_GRACE_MS,
} from "../../src/modules/notifications/notifications.service.js";
import {
  toNotification,
  updatePreferencesSchema,
} from "../../src/modules/notifications/notifications.routes.js";
import { renderEmail } from "../../src/templates/email/index.js";
import { FixedClock } from "../../src/shared/time/clock.js";
import { ReviewStateError } from "../../src/shared/errors/app-error.js";
import { RecordingJobQueue } from "../helpers/jobs.js";

const HOUR = 3600_000;

describe("CSV cells", () => {
  it.each([
    [null, ""],
    [undefined, ""],
    ["plain", "plain"],
    ["a,b", '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ["two\nlines", '"two\nlines"'],
    ["cr\rhere", '"cr\rhere"'],
    ["\rlead", '"\'\rlead"'],
    ["=SUM(A1)", "'=SUM(A1)"],
    ["+1", "'+1"],
    ["-1", "'-1"],
    ["@cmd", "'@cmd"],
    ["\tTab", "'\tTab"],
    ["=a,b", `"'=a,b"`],
    [new Date("2031-01-02T03:04:05.678Z"), "2031-01-02T03:04:05.678Z"],
    [{ a: 1, b: "x,y" }, '"{""a"":1,""b"":""x,y""}"'],
    [[1, 2], '"[1,2]"'],
    [42, "42"],
    ["mid=dle", "mid=dle"],
  ])("%j → %s", (value, cell) => {
    expect(csvCell(value)).toBe(cell);
  });

  it("the header names every column once", () => {
    expect(new Set(AUDIT_CSV_COLUMNS).size).toBe(AUDIT_CSV_COLUMNS.length);
  });
});

describe("time buckets", () => {
  it.each([
    ["2031-03-01", "2031-03-01", "day", 1],
    ["2031-03-01", "2031-03-07", "day", 7],
    ["2031-01-01", "2032-01-01", "day", 366],
    // 2032 is a leap year
    ["2032-02-28", "2032-03-01", "day", 3],
    ["2031-03-01", "2031-03-02", "week", 1], // Saturday and Sunday: one week
    ["2031-03-01", "2031-03-03", "week", 2], // Saturday to Monday: two
    ["2031-03-03", "2031-03-09", "week", 1], // Monday to Sunday
    ["2031-03-01", "2031-03-14", "week", 3],
    ["2031-01-31", "2031-02-01", "month", 2],
    ["2031-01-01", "2031-12-31", "month", 12],
    ["2030-12-15", "2031-01-15", "month", 2],
  ] as const)("%s to %s by %s is %i", (from, to, interval, n) => {
    expect(bucketCount(from, to, interval)).toBe(n);
  });

  it("the query defaults to days in DEFAULT_TIMEZONE and enforces the limits", () => {
    const ok = timeSeriesQuerySchema.parse({
      from: "2031-01-01",
      to: "2031-01-31",
    });
    expect(ok).toEqual({
      from: "2031-01-01",
      to: "2031-01-31",
      interval: "day",
      timeZone: "Asia/Kolkata",
    });
    const fails = (q: Record<string, string>) =>
      !timeSeriesQuerySchema.safeParse(q).success;
    expect(fails({ from: "2031-02-01", to: "2031-01-31" })).toBe(true);
    expect(fails({ from: "2031-01-01", to: "2032-01-02" })).toBe(true);
    expect(fails({ from: "2031-01-01", to: "2032-01-01" })).toBe(false);
    expect(MAX_BUCKETS).toEqual({ day: 366, week: 262, month: 120 });
    expect(
      fails({ from: "2031-01-01", to: "2040-12-31", interval: "month" }),
    ).toBe(false);
    expect(
      fails({ from: "2031-01-01", to: "2041-01-01", interval: "month" }),
    ).toBe(true);
    expect(
      fails({ from: "2031-01-01", to: "2031-01-02", timeZone: "Nowhere/X" }),
    ).toBe(true);
    expect(fails({ from: "31-01-01", to: "2031-01-02" })).toBe(true);
  });

  it("an audit export spans at most 366 days and must not be empty", () => {
    const parse = (from: string, to: string) =>
      auditExportQuerySchema.safeParse({ from, to }).success;
    expect(parse("2031-01-01T00:00:00Z", "2032-01-02T00:00:00Z")).toBe(true);
    expect(parse("2031-01-01T00:00:00Z", "2032-01-02T00:00:00.001Z")).toBe(
      false,
    );
    expect(parse("2031-01-01T00:00:00Z", "2031-01-01T00:00:00Z")).toBe(false);
    expect(parse("2031-01-02", "2031-01-03")).toBe(false); // date-times only
  });
});

describe("reviews", () => {
  const review = {
    id: "r1",
    consultationId: "c1",
    doctorId: "d1",
    patientId: "p1",
    rating: 4,
    comment: null,
    editedAt: null,
    hiddenAt: null,
    hiddenReason: null,
    hiddenById: null,
    createdAt: new Date("2031-01-01T00:00:00Z"),
    updatedAt: new Date("2031-01-01T00:00:00Z"),
  };

  it.each([
    [{ firstName: "Asha", lastName: "Kapoor" }, "Asha K."],
    [{ firstName: " Ravi ", lastName: " iyer" }, "Ravi I."],
    [{ firstName: "Mononym", lastName: "" }, "Mononym"],
    [{ firstName: "", lastName: "Kapoor" }, "Patient"],
    [null, "Patient"],
    [undefined, "Patient"],
  ])("author %j → %s", (profile, name) => {
    expect(authorName(profile)).toBe(name);
  });

  it("is editable for exactly 7 days", () => {
    expect(REVIEW_EDIT_DAYS).toBe(7);
    expect(editableUntil(review).toISOString()).toBe(
      "2031-01-08T00:00:00.000Z",
    );
  });

  it("the public view has no patient id; the author's view says whether it is hidden", () => {
    const pub = toPublicReview({
      ...review,
      editedAt: new Date(),
      patient: { profile: { firstName: "Asha", lastName: "Kapoor" } },
    });
    expect(pub).toEqual({
      id: "r1",
      rating: 4,
      comment: null,
      authorName: "Asha K.",
      createdAt: review.createdAt,
      edited: true,
    });
    expect(JSON.stringify(pub)).not.toContain("p1");
    expect(
      toMyReview({ ...review, hiddenAt: new Date(), hiddenReason: "Spam" }),
    ).toMatchObject({ hidden: true, hiddenReason: "Spam" });
  });

  it("validates bodies", () => {
    const ok = (
      s: { safeParse(v: unknown): { success: boolean } },
      v: unknown,
    ) => s.safeParse(v).success;
    expect(ok(createReviewSchema, { rating: 1 })).toBe(true);
    expect(
      ok(createReviewSchema, { rating: 5, comment: "Fine\r\n\tthanks" }),
    ).toBe(true);
    expect(ok(createReviewSchema, { rating: 5, comment: "nul\u0000" })).toBe(
      false,
    );
    expect(ok(createReviewSchema, { rating: 5, comment: "del\u007f" })).toBe(
      false,
    );
    expect(
      ok(createReviewSchema, { rating: 5, comment: "esc\u001b[31m" }),
    ).toBe(false);
    expect(ok(updateReviewSchema, { comment: null })).toBe(true);
    expect(ok(updateReviewSchema, {})).toBe(false);
    expect(ok(updateReviewSchema, { rating: 3, hidden: false })).toBe(false);
    expect(ok(hideReviewSchema, { reason: "  ab  " })).toBe(false);
    expect(ok(hideReviewSchema, { reason: "x".repeat(501) })).toBe(false);
  });

  it("state errors are 409s with their own codes", () => {
    const e = new ReviewStateError("REVIEW_EXISTS", "already");
    expect(e.statusCode).toBe(409);
    expect(e.errorCode).toBe("REVIEW_EXISTS");
  });
});

describe("notification events", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const at = "2031-03-01T10:00:00.000Z";
  const all: NotificationEvent[] = [
    { kind: "booking.confirmed", consultationId: id },
    { kind: "booking.cancelled", consultationId: id, notifyDoctor: true },
    { kind: "booking.rescheduled", consultationId: id, startsAt: at },
    { kind: "payment.receipt", paymentId: id },
    {
      kind: "consultation.reminder",
      consultationId: id,
      startsAt: at,
      lead: "24h",
    },
    {
      kind: "consultation.reminder",
      consultationId: id,
      startsAt: at,
      lead: "1h",
    },
    {
      kind: "verification.decided",
      doctorId: id,
      outcome: "REVOKED",
      ref: "1790000000000",
    },
    { kind: "password.changed", userId: id, ref: "v3" },
  ];

  it("each event has its own valid job id", () => {
    const ids = all.map(notificationJobId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const jobId of ids) expect(jobId).toMatch(JOB_ID_PATTERN);
    expect(notificationJobId(all[4]!)).toBe(
      reminderJobId(id, new Date(at), "24h"),
    );
  });

  it("the job accepts exactly these shapes", () => {
    for (const e of all)
      expect(JOB_PAYLOADS["notifications.dispatch"].parse(e)).toEqual(e);
    const bad = [
      { kind: "booking.confirmed" },
      { kind: "booking.confirmed", consultationId: "nope" },
      { kind: "booking.confirmed", consultationId: id, extra: 1 },
      {
        kind: "consultation.reminder",
        consultationId: id,
        startsAt: at,
        lead: "2h",
      },
      {
        kind: "consultation.reminder",
        consultationId: id,
        startsAt: "tomorrow",
        lead: "1h",
      },
      {
        kind: "verification.decided",
        doctorId: id,
        outcome: "MAYBE",
        ref: "x",
      },
      { kind: "password.changed", userId: id, ref: "has:colon" },
      { kind: "unknown", id },
    ];
    for (const b of bad) {
      expect(
        notificationEventSchema.safeParse(b).success,
        JSON.stringify(b),
      ).toBe(false);
    }
  });

  it("a bad event fails the job permanently; a 4xx from the dispatcher too", async () => {
    const deps = {
      mailer: new MemoryMailer(),
      sms: { send: async () => ({ id: "s" }) },
      runBookingMaintenance: async () => 0,
      cleanupExpiredUploads: async () => 0,
      cleanupStaleTokens: async () => 0,
      generateSlots: async () => 0,
      closeVideoRoom: async () => 0,
      submitRefund: async () => 0,
      issueInvoice: async () => 0,
      sweepPayments: async () => 0,
      sweepNotifications: async () => 0,
    };
    const handlers = createJobHandlers({
      ...deps,
      dispatchNotification: async () => {
        throw new ReviewStateError("REVIEW_EXISTS", "4xx");
      },
    });
    await expect(
      handlers["notifications.dispatch"]({ kind: "x" }),
    ).rejects.toBeInstanceOf(PermanentJobError);
    await expect(
      handlers["notifications.dispatch"](all[0]),
    ).rejects.toBeInstanceOf(PermanentJobError);
    const transient = createJobHandlers({
      ...deps,
      dispatchNotification: async () => {
        throw new Error("db down");
      },
    });
    const err = await transient["notifications.dispatch"](all[0]).catch(
      (e) => e,
    );
    expect(err).not.toBeInstanceOf(PermanentJobError);
    await expect(
      transient["notifications.sweep"]({ extra: 1 }),
    ).rejects.toBeInstanceOf(PermanentJobError);
  });
});

describe("planning reminders", () => {
  let previous: JobQueue | null;
  let queue: RecordingJobQueue;
  const start = new Date("2031-03-10T10:00:00.000Z");
  const c = {
    id: "22222222-2222-4222-8222-222222222222",
    scheduledStartTime: start,
  };

  beforeEach(() => {
    previous = peekJobQueue();
    queue = new RecordingJobQueue();
    setJobQueue(queue);
  });
  afterEach(() => setJobQueue(previous));

  const at = (msBeforeStart: number) =>
    new NotificationsService(new FixedClock(start.getTime() - msBeforeStart));
  const planned = () =>
    queue.jobs.map((j) => ({
      lead: (j.payload as { lead: string }).lead,
      delayMs: j.delayMs,
    }));

  it("two days ahead: both, each delayed to its time", async () => {
    expect(await at(48 * HOUR).scheduleReminders(c)).toBe(2);
    expect(planned()).toEqual([
      { lead: "24h", delayMs: 24 * HOUR },
      { lead: "1h", delayMs: 47 * HOUR },
    ]);
  });

  it("exactly 24 hours ahead: the 24-hour one is due now, so it is left out", async () => {
    expect(await at(24 * HOUR).scheduleReminders(c)).toBe(1);
    expect(planned()).toEqual([{ lead: "1h", delayMs: 23 * HOUR }]);
  });

  it("within the hour, or past the start: none", async () => {
    expect(await at(30 * 60_000).scheduleReminders(c)).toBe(0);
    expect(await at(0).scheduleReminders(c)).toBe(0);
    expect(await at(-HOUR).scheduleReminders(c, { late: true })).toBe(0);
    expect(queue.jobs).toEqual([]);
  });

  it("the sweep sends a missed one at once within the grace, not after", async () => {
    const within = 24 * HOUR - REMINDER_GRACE_MS;
    expect(await at(within).scheduleReminders(c, { late: true })).toBe(2);
    expect(planned()[0]).toEqual({ lead: "24h", delayMs: 0 });
    queue.jobs.length = 0;
    expect(await at(within - 1).scheduleReminders(c, { late: true })).toBe(1);
    expect(planned()).toEqual([
      { lead: "1h", delayMs: 23 * HOUR - REMINDER_GRACE_MS - 1 },
    ]);
  });

  it("planning twice queues each reminder once; cancelling removes both", async () => {
    const s = at(48 * HOUR);
    await s.scheduleReminders(c);
    await s.scheduleReminders(c);
    expect(queue.jobs).toHaveLength(2);
    await s.cancelReminders(c.id, start);
    expect(queue.jobs).toEqual([]);
    // Cancelling what is not there is harmless.
    await expect(s.cancelReminders(c.id, start)).resolves.toBeUndefined();
  });

  it("a queue outage is logged, not thrown", async () => {
    setJobQueue({
      enqueue: () => Promise.reject(new Error("redis down")),
      remove: () => Promise.reject(new Error("redis down")),
      close: async () => {},
    });
    const s = at(48 * HOUR);
    expect(await s.queue({ kind: "payment.receipt", paymentId: c.id })).toBe(
      false,
    );
    expect(await s.scheduleReminders(c)).toBe(0);
    await expect(s.cancelReminders(c.id, start)).resolves.toBeUndefined();
  });

  it("the leads are 24 hours and 1 hour", () => {
    expect(REMINDER_LEADS).toEqual({ "24h": 24 * HOUR, "1h": HOUR });
  });
});

describe("preferences and the inbox view", () => {
  it("a user with no row gets the defaults: emails on, SMS off", () => {
    expect(preferencesOf(null)).toEqual({
      bookingEmail: true,
      paymentEmail: true,
      reminderEmail: true,
      reminderSms: false,
      timeZone: null,
    });
    // A copy, not the shared default.
    preferencesOf(null).bookingEmail = false;
    expect(DEFAULT_PREFERENCES.bookingEmail).toBe(true);
  });

  it("validates a change", () => {
    const ok = (v: unknown) => updatePreferencesSchema.safeParse(v).success;
    expect(ok({ reminderSms: true })).toBe(true);
    expect(ok({ timeZone: "Europe/London" })).toBe(true);
    expect(ok({ timeZone: null })).toBe(true);
    expect(ok({ timeZone: "Europe/Nowhere" })).toBe(false);
    expect(ok({})).toBe(false);
    expect(ok({ marketingEmail: true })).toBe(false);
  });

  it("shows only string ids from a notification's data", () => {
    const n = {
      id: "n",
      type: "PAYMENT_RECEIPT" as const,
      title: "t",
      body: "b",
      readAt: null,
      createdAt: new Date(),
    };
    expect(
      toNotification({ ...n, data: { paymentId: "p", count: 3 } }).data,
    ).toEqual({
      paymentId: "p",
    });
    expect(toNotification({ ...n, data: null }).data).toEqual({});
    expect(toNotification({ ...n, data: ["x"] }).data).toEqual({});
    expect(toNotification({ ...n, data: null }).read).toBe(false);
  });
});

describe("the new emails", () => {
  const startsAt = new Date("2030-01-15T03:30:00Z");

  it("a reminder says when in words", () => {
    const vars = {
      firstName: "Asha",
      withName: "Dr. Vaidya",
      startsAt,
      timeZone: "Asia/Kolkata",
      joinUrl: "https://app.example/consultations/1",
    };
    expect(
      renderEmail("consultation-reminder", { ...vars, lead: "1h" }).text,
    ).toContain("in about an hour");
    expect(
      renderEmail("consultation-reminder", { ...vars, lead: "24h" }).text,
    ).toContain("tomorrow");
    expect(() =>
      renderEmail("consultation-reminder", { ...vars, lead: "2h" } as never),
    ).toThrow();
  });

  it("a receipt takes fixed-point amounts and a currency code only", () => {
    const vars = {
      firstName: "Asha",
      bookingReference: "AMR-1",
      amount: "750.00",
      currency: "INR",
      paidAt: startsAt,
      timeZone: "Asia/Kolkata",
      manageUrl: "https://app.example/bookings/1",
    };
    expect(renderEmail("payment-receipt", vars).text).toContain("INR 750.00");
    expect(() =>
      renderEmail("payment-receipt", { ...vars, amount: "750" }),
    ).toThrow();
    expect(() =>
      renderEmail("payment-receipt", { ...vars, amount: "-1.00" }),
    ).toThrow();
    expect(() =>
      renderEmail("payment-receipt", { ...vars, currency: "inr" }),
    ).toThrow();
  });

  it("names are escaped in HTML", () => {
    const out = renderEmail("booking-rescheduled", {
      firstName: "<b>Asha</b>",
      doctorName: "Dr. <script>",
      bookingReference: "AMR-1",
      startsAt,
      timeZone: "Asia/Kolkata",
      manageUrl: "https://app.example/bookings/1",
    });
    expect(out.html).not.toContain("<script>");
    expect(out.html).toContain("&lt;b&gt;Asha&lt;/b&gt;");
    expect(out.subject).toBe("Your consultation was moved");
  });
});
