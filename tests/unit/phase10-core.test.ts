/** Phase 10 units: schedule windows, template rules, rescheduling rules. */
import { describe, it, expect } from "vitest";
import { ConsultationStatus as S, Weekday } from "@prisma/client";
import {
  formatMinutes,
  parseMinutes,
  templatesOverlap,
  templateWindows,
  weekdayOf,
  windowsOn,
  type TemplateSchedule,
} from "../../src/modules/availability/slot-windows.js";
import {
  createTemplateSchema,
  updateTemplateSchema,
} from "../../src/modules/availability/templates.schemas.js";
import { canReschedule } from "../../src/modules/consultations/state-machine.js";
import { bookingReferenceParams } from "../../src/modules/bookings/bookings.schemas.js";
import { searchTtlSec } from "../../src/modules/search/search.service.js";
import type { DoctorSearchCard } from "../../src/modules/search/search.dto.js";
import { addDays, zonedDate } from "../../src/shared/utils/timezone.js";
import { env } from "../../src/config/environment.js";
import { generateBookingReference } from "../../src/modules/bookings/bookings.repository.js";

const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const template = (over: Partial<TemplateSchedule> = {}): TemplateSchedule => ({
  weekday: Weekday.MONDAY,
  startMinute: 9 * 60,
  endMinute: 10 * 60,
  slotDurationMinutes: 30,
  bufferMinutes: 0,
  timezone: "UTC",
  effectiveFrom: day("2020-01-01"),
  effectiveTo: null,
  ...over,
});
const starts = (t: TemplateSchedule, now: string, horizon?: number) =>
  templateWindows(t, new Date(now), horizon).map((w) =>
    w.startTime.toISOString(),
  );

describe("calendar helpers", () => {
  it("zonedDate is the local calendar date on both sides of midnight", () => {
    const at = new Date("2026-01-01T19:00:00Z");
    expect(zonedDate(at, "UTC")).toBe("2026-01-01");
    expect(zonedDate(at, "Asia/Kolkata")).toBe("2026-01-02");
    expect(
      zonedDate(new Date("2026-01-01T02:00:00Z"), "America/New_York"),
    ).toBe("2025-12-31");
  });

  it("addDays crosses months, years and leap days", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("knows the weekday of a date", () => {
    expect(weekdayOf("2026-01-04")).toBe(Weekday.SUNDAY);
    expect(weekdayOf("2026-01-05")).toBe(Weekday.MONDAY);
    expect(weekdayOf("2026-01-10")).toBe(Weekday.SATURDAY);
  });

  it("HH:MM and minutes convert both ways, up to 24:00", () => {
    for (const [text, minutes] of [
      ["00:00", 0],
      ["09:05", 545],
      ["23:59", 1439],
      ["24:00", 1440],
    ] as const) {
      expect(parseMinutes(text)).toBe(minutes);
      expect(formatMinutes(minutes)).toBe(text);
    }
  });
});

describe("templateWindows", () => {
  it("covers every matching weekday in the 14 days from today", () => {
    expect(starts(template(), "2026-01-01T00:00:00Z")).toEqual([
      "2026-01-05T09:00:00.000Z",
      "2026-01-05T09:30:00.000Z",
      "2026-01-12T09:00:00.000Z",
      "2026-01-12T09:30:00.000Z",
    ]);
    // Day 14 is the last one: the Monday two weeks after a Monday is out.
    const from = starts(template(), "2026-01-05T00:00:00Z");
    expect(from.at(-1)).toBe("2026-01-12T09:30:00.000Z");
  });

  it("leaves out slots of today that already started", () => {
    expect(starts(template(), "2026-01-05T09:00:00Z", 1)).toEqual([
      "2026-01-05T09:30:00.000Z",
    ]);
  });

  it("the weekday is the local one, not the UTC one", () => {
    // Monday 01:00 in Kolkata is still Sunday in UTC.
    expect(
      starts(
        template({
          timezone: "Asia/Kolkata",
          startMinute: 60,
          endMinute: 90,
        }),
        "2026-01-01T00:00:00Z",
        7,
      ),
    ).toEqual(["2026-01-04T19:30:00.000Z"]);
  });

  it("today is the local date, not the UTC one", () => {
    // 19:00 UTC on Monday is already Tuesday in Kolkata.
    expect(
      starts(
        template({ weekday: Weekday.TUESDAY, timezone: "Asia/Kolkata" }),
        "2026-01-05T19:00:00Z",
        1,
      ),
    ).toEqual(["2026-01-06T03:30:00.000Z", "2026-01-06T04:00:00.000Z"]);
  });

  it("effective dates are inclusive on both ends", () => {
    const at = (from: string, to: string | null) =>
      starts(
        template({
          endMinute: 9 * 60 + 30,
          effectiveFrom: day(from),
          effectiveTo: to ? day(to) : null,
        }),
        "2026-01-01T00:00:00Z",
      ).map((s) => s.slice(0, 10));
    expect(at("2026-01-05", null)).toEqual(["2026-01-05", "2026-01-12"]);
    expect(at("2026-01-06", null)).toEqual(["2026-01-12"]);
    expect(at("2020-01-01", "2026-01-05")).toEqual(["2026-01-05"]);
    expect(at("2020-01-01", "2026-01-04")).toEqual([]);
    expect(at("2026-06-01", null)).toEqual([]);
  });

  it("keeps the local time across a DST change (New York, 8 March 2026)", () => {
    const sunday = template({
      weekday: Weekday.SUNDAY,
      timezone: "America/New_York",
      endMinute: 9 * 60 + 30,
    });
    // 1 March is EST (14:00 UTC), 8 March is EDT (13:00 UTC): 09:00 on both.
    expect(starts(sunday, "2026-03-01T00:00:00Z")).toEqual([
      "2026-03-01T14:00:00.000Z",
      "2026-03-08T13:00:00.000Z",
    ]);
  });

  it("a window across the spring-forward gap loses the missing hour", () => {
    const w = windowsOn(
      "2026-03-08",
      {
        startMinute: 60,
        endMinute: 240,
        slotDurationMinutes: 60,
        bufferMinutes: 0,
        timezone: "America/New_York",
      },
      new Date("2026-03-01T00:00:00Z"),
    );
    // 01:00-04:00 local is two real hours, not three.
    expect(w.map((x) => x.startTime.toISOString())).toEqual([
      "2026-03-08T06:00:00.000Z",
      "2026-03-08T07:00:00.000Z",
    ]);
  });

  it("a window across the fall-back overlap gains an hour, without overlaps", () => {
    const w = windowsOn(
      "2026-11-01",
      {
        startMinute: 0,
        endMinute: 180,
        slotDurationMinutes: 60,
        bufferMinutes: 0,
        timezone: "America/New_York",
      },
      new Date("2026-10-01T00:00:00Z"),
    );
    expect(w).toHaveLength(4);
    for (let i = 1; i < w.length; i++) {
      expect(w[i]!.startTime.getTime()).toBe(w[i - 1]!.endTime.getTime());
    }
  });

  it("runs to midnight with 24:00", () => {
    expect(
      starts(
        template({ startMinute: 23 * 60, endMinute: 1440 }),
        "2026-01-05T00:00:00Z",
        1,
      ),
    ).toEqual(["2026-01-05T23:00:00.000Z", "2026-01-05T23:30:00.000Z"]);
  });
});

describe("templatesOverlap", () => {
  const base = template();
  it.each([
    ["the same hours", {}, true],
    ["partly the same hours", { startMinute: 570, endMinute: 700 }, true],
    ["back to back", { startMinute: 600, endMinute: 660 }, false],
    ["another weekday", { weekday: Weekday.TUESDAY }, false],
    ["another zone (left to generation)", { timezone: "Asia/Kolkata" }, false],
  ] as const)("%s: %s", (_name, over, expected) => {
    expect(templatesOverlap(base, template(over))).toBe(expected);
    expect(templatesOverlap(template(over), base)).toBe(expected);
  });

  it("only when the effective dates meet (inclusive)", () => {
    const until = template({ effectiveTo: day("2026-01-31") });
    expect(
      templatesOverlap(until, template({ effectiveFrom: day("2026-02-01") })),
    ).toBe(false);
    expect(
      templatesOverlap(until, template({ effectiveFrom: day("2026-01-31") })),
    ).toBe(true);
  });
});

describe("template request schemas", () => {
  const valid = { weekday: "MONDAY", startTime: "09:00", endTime: "17:00" };

  it("fills in the defaults", () => {
    expect(createTemplateSchema.parse(valid)).toEqual({
      ...valid,
      slotDurationMinutes: 30,
      bufferMinutes: 5,
      timezone: env.DEFAULT_TIMEZONE,
      effectiveTo: null,
    });
  });

  it.each([
    { startTime: "9:00" },
    { startTime: "24:00" },
    { endTime: "24:01" },
    { endTime: "12:60" },
    { weekday: "Monday" },
    { weekday: 1 },
    { slotDurationMinutes: 14 },
    { slotDurationMinutes: 241 },
    { bufferMinutes: -1 },
    { timezone: "Mars/Olympus" },
    { effectiveFrom: "2026-02-30" },
  ])("rejects %o", (bad) => {
    expect(createTemplateSchema.safeParse({ ...valid, ...bad }).success).toBe(
      false,
    );
  });

  it("a patch adds no defaults, may clear effectiveTo and can't be empty", () => {
    expect(updateTemplateSchema.parse({ endTime: "24:00" })).toEqual({
      endTime: "24:00",
    });
    expect(updateTemplateSchema.parse({ effectiveTo: null })).toEqual({
      effectiveTo: null,
    });
    expect(updateTemplateSchema.safeParse({}).success).toBe(false);
  });
});

describe("canReschedule (D10)", () => {
  const now = new Date("2026-01-01T10:00:00Z");
  const booking = (over = {}) => ({
    status: S.SCHEDULED as S,
    scheduledStartTime: new Date("2026-01-02T10:00:00Z"),
    rescheduleCount: 0,
    ...over,
  });
  const code = (over: object) => {
    const r = canReschedule(booking(over), now);
    return r.ok ? "OK" : r.code;
  };

  it("only a confirmed booking", () => {
    for (const status of Object.values(S)) {
      expect(code({ status })).toBe(
        status === S.SCHEDULED ? "OK" : "NOT_SCHEDULED",
      );
    }
  });

  it("until exactly two hours before it starts", () => {
    expect(
      code({ scheduledStartTime: new Date("2026-01-01T12:00:00.000Z") }),
    ).toBe("OK");
    expect(
      code({ scheduledStartTime: new Date("2026-01-01T11:59:59.999Z") }),
    ).toBe("TOO_LATE");
  });

  it("at most twice", () => {
    expect(code({ rescheduleCount: 1 })).toBe("OK");
    expect(code({ rescheduleCount: 2 })).toBe("LIMIT_REACHED");
  });
});

describe("booking reference parameter", () => {
  it("accepts generated references, in any case", () => {
    const reference = generateBookingReference();
    expect(
      bookingReferenceParams.parse({ reference: reference.toLowerCase() }),
    ).toEqual({ reference });
  });

  it.each([
    "",
    "DVT",
    "DVT-20260101-",
    "XXX-20260101-ABCDEFGH",
    // The prefix used before the rename to Divish Telemedicine.
    "AMR-20260101-ABCDEFGH",
    "DVT-1' OR 1",
  ])("rejects %j", (reference) => {
    expect(bookingReferenceParams.safeParse({ reference }).success).toBe(false);
  });
});

describe("searchTtlSec", () => {
  const now = new Date("2026-01-01T10:00:00Z");
  const card = (startTime: string | null) =>
    ({
      nextAvailableSlot: startTime && {
        id: "s",
        startTime,
        endTime: startTime,
      },
    }) as DoctorSearchCard;

  it("is short, and never outlives the first slot shown", () => {
    expect(searchTtlSec([], now)).toBe(60);
    expect(searchTtlSec([card(null)], now)).toBe(60);
    expect(searchTtlSec([card("2026-01-01T12:00:00Z")], now)).toBe(60);
    expect(
      searchTtlSec(
        [card("2026-01-01T12:00:00Z"), card("2026-01-01T10:00:20Z")],
        now,
      ),
    ).toBe(20);
    expect(searchTtlSec([card("2026-01-01T10:00:00Z")], now)).toBe(0);
  });
});
