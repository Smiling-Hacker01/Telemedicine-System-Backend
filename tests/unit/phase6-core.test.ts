/**
 * Phase 6 unit tests: time zones, slot windows, search cache keys, query
 * schemas and the connection-pool URL.
 */
import { describe, expect, it } from "vitest";
import {
  isValidTimeZone,
  timeZoneOffsetMs,
  zonedDayBounds,
  zonedTimeToUtc,
} from "../../src/shared/utils/timezone.js";
import { AvailabilityService } from "../../src/modules/availability/availability.service.js";
import {
  MAX_UNSCOPED_RANGE_DAYS,
  bulkCreateSlotsSchema,
  querySlotsSchema,
} from "../../src/modules/availability/availability.schemas.js";
import { availabilityWindow } from "../../src/modules/search/search.service.js";
import { searchCacheKey } from "../../src/modules/search/search-cache.js";
import { searchDoctorsSchema } from "../../src/modules/search/search.schemas.js";
import {
  adminBookingsQuerySchema,
  adminDoctorsQuerySchema,
  auditQuerySchema,
} from "../../src/modules/admin/admin.schemas.js";
import { withConnectionLimit } from "../../src/config/database.js";
import { refinedEnvironmentSchema } from "../../src/config/environment.js";

const iso = (d: Date) => d.toISOString();
const DOCTOR = "11111111-1111-4111-8111-111111111111";

describe("time zones", () => {
  it("recognises IANA zones and rejects anything else", () => {
    expect(isValidTimeZone("Asia/Kolkata")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone("A".repeat(65))).toBe(false);
  });

  it("knows the IST offset (+05:30, no DST)", () => {
    expect(
      timeZoneOffsetMs(new Date("2030-01-15T00:00:00Z"), "Asia/Kolkata"),
    ).toBe(330 * 60_000);
    expect(
      timeZoneOffsetMs(new Date("2030-07-15T00:00:00Z"), "Asia/Kolkata"),
    ).toBe(330 * 60_000);
  });

  it("converts local wall time to UTC in IST", () => {
    expect(iso(zonedTimeToUtc("2030-01-15", 9 * 60, "Asia/Kolkata"))).toBe(
      "2030-01-15T03:30:00.000Z",
    );
    // Local midnight is the previous UTC evening.
    expect(iso(zonedTimeToUtc("2030-01-15", 0, "Asia/Kolkata"))).toBe(
      "2030-01-14T18:30:00.000Z",
    );
  });

  it("IST day bounds span 18:30Z → 18:30Z", () => {
    const { start, end } = zonedDayBounds("2030-01-15", "Asia/Kolkata");
    expect(iso(start)).toBe("2030-01-14T18:30:00.000Z");
    expect(iso(end)).toBe("2030-01-15T18:30:00.000Z");
  });

  it("handles New York standard and daylight time", () => {
    expect(iso(zonedTimeToUtc("2030-01-15", 9 * 60, "America/New_York"))).toBe(
      "2030-01-15T14:00:00.000Z",
    );
    expect(iso(zonedTimeToUtc("2030-07-15", 9 * 60, "America/New_York"))).toBe(
      "2030-07-15T13:00:00.000Z",
    );
  });

  it("a time in the spring-forward gap shifts forward (02:30 → 03:30 EDT)", () => {
    // 2030-03-10: clocks go 02:00 EST → 03:00 EDT.
    expect(
      iso(zonedTimeToUtc("2030-03-10", 2 * 60 + 30, "America/New_York")),
    ).toBe("2030-03-10T07:30:00.000Z");
  });

  it("an ambiguous fall-back time resolves to the earlier instant", () => {
    // 2030-11-03: 01:30 happens twice (EDT, then EST); EDT is earlier.
    expect(iso(zonedTimeToUtc("2030-11-03", 60 + 30, "America/New_York"))).toBe(
      "2030-11-03T05:30:00.000Z",
    );
  });

  it("DST days are 23 and 25 hours long", () => {
    const spring = zonedDayBounds("2030-03-10", "America/New_York");
    const fall = zonedDayBounds("2030-11-03", "America/New_York");
    expect(spring.end.getTime() - spring.start.getTime()).toBe(23 * 3_600_000);
    expect(fall.end.getTime() - fall.start.getTime()).toBe(25 * 3_600_000);
  });

  it("UTC is the identity", () => {
    expect(iso(zonedTimeToUtc("2030-01-15", 9 * 60, "UTC"))).toBe(
      "2030-01-15T09:00:00.000Z",
    );
  });
});

describe("AvailabilityService.bulkWindows in a time zone (QA-31b)", () => {
  const base = {
    date: "2030-01-15",
    startHour: 9,
    endHour: 11,
    slotDurationMinutes: 30,
    bufferMinutes: 10,
  };

  it("09:00 IST is 03:30 UTC", () => {
    const w = AvailabilityService.bulkWindows(
      { ...base, timezone: "Asia/Kolkata" },
      new Date("2030-01-01T00:00:00Z"),
    );
    expect(w.map((x) => iso(x.startTime))).toEqual([
      "2030-01-15T03:30:00.000Z",
      "2030-01-15T04:10:00.000Z",
      "2030-01-15T04:50:00.000Z",
    ]);
  });

  it("a window across the spring-forward gap keeps real (UTC) durations", () => {
    // 01:00–04:00 local on the spring-forward day is only 2 real hours.
    const w = AvailabilityService.bulkWindows(
      {
        ...base,
        date: "2030-03-10",
        startHour: 1,
        endHour: 4,
        slotDurationMinutes: 60,
        bufferMinutes: 0,
        timezone: "America/New_York",
      },
      new Date("2030-01-01T00:00:00Z"),
    );
    expect(w.map((x) => iso(x.startTime))).toEqual([
      "2030-03-10T06:00:00.000Z",
      "2030-03-10T07:00:00.000Z",
    ]);
  });

  it("the bulk schema defaults the zone and rejects unknown ones", () => {
    const ok = bulkCreateSlotsSchema.safeParse(base);
    expect(ok.success && ok.data.timezone).toBe("Asia/Kolkata");
    expect(
      bulkCreateSlotsSchema.safeParse({ ...base, timezone: "Nowhere/Land" })
        .success,
    ).toBe(false);
  });
});

describe("search availability window (QA-32c)", () => {
  it("is the whole IST day when the day is in the future", () => {
    const w = availabilityWindow(
      "2030-01-15",
      "Asia/Kolkata",
      new Date("2030-01-01T00:00:00Z"),
    );
    expect(w && iso(w.gte)).toBe("2030-01-14T18:30:00.000Z");
    expect(w && iso(w.lt)).toBe("2030-01-15T18:30:00.000Z");
  });

  it("starts now when the day is today", () => {
    const now = new Date("2030-01-15T10:00:00Z");
    const w = availabilityWindow("2030-01-15", "Asia/Kolkata", now);
    expect(w && iso(w.gte)).toBe(iso(now));
  });

  it("is null when the day is over", () => {
    expect(
      availabilityWindow(
        "2030-01-15",
        "Asia/Kolkata",
        new Date("2030-01-15T18:30:00Z"),
      ),
    ).toBeNull();
  });
});

describe("search cache keys (QA-34)", () => {
  it("do not depend on property order", () => {
    expect(searchCacheKey("3", { a: 1, b: "x" })).toBe(
      searchCacheKey("3", { b: "x", a: 1 }),
    );
  });

  it("change with the version and with the query", () => {
    const k = searchCacheKey("3", { a: 1 });
    expect(k).toMatch(/^search:v3:[0-9a-f]{64}$/);
    expect(searchCacheKey("4", { a: 1 })).not.toBe(k);
    expect(searchCacheKey("3", { a: 2 })).not.toBe(k);
  });

  it("the search schema takes a tz and rejects bad ones", () => {
    expect(searchDoctorsSchema.safeParse({ tz: "UTC" }).success).toBe(true);
    expect(searchDoctorsSchema.safeParse({ tz: "Bad/Zone" }).success).toBe(
      false,
    );
  });
});

describe("slot list query (QA-33)", () => {
  it("needs a doctorId or both dates", () => {
    expect(querySlotsSchema.safeParse({}).success).toBe(false);
    expect(
      querySlotsSchema.safeParse({ startDate: "2030-01-01" }).success,
    ).toBe(false);
    expect(querySlotsSchema.safeParse({ doctorId: DOCTOR }).success).toBe(true);
    expect(
      querySlotsSchema.safeParse({
        startDate: "2030-01-01",
        endDate: "2030-01-02",
      }).success,
    ).toBe(true);
  });

  it("defaults to open slots, page 1 of 100, max 500", () => {
    const q = querySlotsSchema.parse({ doctorId: DOCTOR });
    expect(q).toMatchObject({ status: "AVAILABLE", page: 1, limit: 100 });
    expect(
      querySlotsSchema.safeParse({ doctorId: DOCTOR, limit: 501 }).success,
    ).toBe(false);
  });

  it("rejects reversed bounds of the same kind", () => {
    expect(
      querySlotsSchema.safeParse({
        startDate: "2030-01-02",
        endDate: "2030-01-01",
      }).success,
    ).toBe(false);
  });

  it("caps an unscoped range at a month", () => {
    expect(MAX_UNSCOPED_RANGE_DAYS).toBe(31);
  });
});

describe("admin query schemas (QA-42, QA-52)", () => {
  it("doctors: verified is a real boolean ('false' is false)", () => {
    expect(adminDoctorsQuerySchema.parse({ verified: "false" }).verified).toBe(
      false,
    );
    expect(adminDoctorsQuerySchema.parse({ verified: "true" }).verified).toBe(
      true,
    );
    expect(adminDoctorsQuerySchema.safeParse({ verified: "yes" }).success).toBe(
      false,
    );
  });

  it("doctors: bounded page size and search text", () => {
    expect(adminDoctorsQuerySchema.safeParse({ limit: 101 }).success).toBe(
      false,
    );
    expect(adminDoctorsQuerySchema.safeParse({ q: "   " }).success).toBe(false);
  });

  it("bookings and audit logs: from must not be after to", () => {
    const reversed = {
      from: "2030-02-01T00:00:00Z",
      to: "2030-01-01T00:00:00Z",
    };
    expect(adminBookingsQuerySchema.safeParse(reversed).success).toBe(false);
    expect(auditQuerySchema.safeParse(reversed).success).toBe(false);
    expect(
      adminBookingsQuerySchema.safeParse({
        from: reversed.to,
        to: reversed.from,
      }).success,
    ).toBe(true);
  });

  it("bookings: status must be a real status, ids must be uuids", () => {
    expect(adminBookingsQuerySchema.safeParse({ status: "NOPE" }).success).toBe(
      false,
    );
    expect(adminBookingsQuerySchema.safeParse({ doctorId: "x" }).success).toBe(
      false,
    );
  });

  it("audit logs: outcome is an enum", () => {
    expect(auditQuerySchema.safeParse({ outcome: "SUCCESS" }).success).toBe(
      true,
    );
    expect(auditQuerySchema.safeParse({ outcome: "MAYBE" }).success).toBe(
      false,
    );
  });
});

describe("database pool (QA-35)", () => {
  it("sets connection_limit from DATABASE_POOL_MAX", () => {
    const url = withConnectionLimit(
      "postgresql://u:p@localhost:5432/db?schema=public",
      25,
    );
    expect(new URL(url).searchParams.get("connection_limit")).toBe("25");
    expect(new URL(url).searchParams.get("schema")).toBe("public");
  });

  it("overrides a connection_limit already in the URL", () => {
    const url = withConnectionLimit(
      "postgresql://u:p@localhost:5432/db?connection_limit=5",
      40,
    );
    expect(new URL(url).searchParams.getAll("connection_limit")).toEqual([
      "40",
    ]);
  });

  it("validates the pool size and the default time zone", () => {
    const base = Object.fromEntries(
      Object.entries(process.env).filter(([, v]) => v !== undefined),
    );
    expect(
      refinedEnvironmentSchema.safeParse({ ...base, DATABASE_POOL_MAX: "0" })
        .success,
    ).toBe(false);
    expect(
      refinedEnvironmentSchema.safeParse({
        ...base,
        DEFAULT_TIMEZONE: "Not/AZone",
      }).success,
    ).toBe(false);
    expect(
      refinedEnvironmentSchema.safeParse({
        ...base,
        DEFAULT_TIMEZONE: "America/New_York",
      }).success,
    ).toBe(true);
  });
});
