import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MONEY_MAX,
  email,
  existingPassword,
  hasAtMostTwoDecimals,
  idParams,
  isRealCalendarDate,
  isoDate,
  isoDateTime,
  money,
  newPassword,
  pagination,
  phone,
  text,
} from "../../src/shared/validation/schemas.js";
import { canonicalJson } from "../../src/shared/utils/canonical-json.js";
import { computeRequestHash } from "../../src/shared/middleware/idempotency.middleware.js";
import { searchDoctorsSchema } from "../../src/modules/search/search.schemas.js";
import { queryBookingsSchema } from "../../src/modules/bookings/bookings.schemas.js";
import {
  createDoctorProfileSchema,
  updateDoctorProfileSchema,
} from "../../src/modules/doctors/doctors.schemas.js";
import { querySlotsSchema } from "../../src/modules/availability/availability.schemas.js";
import { createPrescriptionSchema } from "../../src/modules/prescriptions/prescriptions.schemas.js";

const ok = (schema: z.ZodTypeAny, v: unknown) => schema.safeParse(v).success;

describe("isoDate / isRealCalendarDate", () => {
  it.each(["2026-01-01", "2028-02-29", "2026-12-31"])("accepts %s", (d) => {
    expect(ok(isoDate(), d)).toBe(true);
  });
  it.each([
    "2026-02-29", // not a leap year
    "2026-02-31",
    "2026-13-01",
    "2026-00-10",
    "2026-04-31",
    "2026-1-1",
    "26-01-01",
    "2026-01-01T00:00:00Z",
    "",
  ])("rejects %s", (d) => {
    expect(ok(isoDate(), d)).toBe(false);
  });
  it("is exposed as a plain predicate", () => {
    expect(isRealCalendarDate("2030-02-31")).toBe(false);
    expect(isRealCalendarDate("2030-02-28")).toBe(true);
  });
});

describe("isoDateTime", () => {
  it("accepts Z and numeric offsets", () => {
    expect(ok(isoDateTime(), "2026-01-01T10:00:00Z")).toBe(true);
    expect(ok(isoDateTime(), "2026-01-01T10:00:00.123+05:30")).toBe(true);
  });
  it("rejects dates without a time or timezone", () => {
    expect(ok(isoDateTime(), "2026-01-01")).toBe(false);
    expect(ok(isoDateTime(), "2026-01-01T10:00:00")).toBe(false);
  });
});

describe("text", () => {
  it("trims and rejects whitespace-only input", () => {
    expect(text(1, 5).parse("  abc  ")).toBe("abc");
    expect(ok(text(1, 5), "    ")).toBe(false);
    expect(ok(text(1, 5), "abcdef")).toBe(false);
  });
});

describe("email", () => {
  it("trims and lower-cases", () => {
    expect(email.parse("  John.Doe@Example.COM ")).toBe("john.doe@example.com");
  });
  it("rejects invalid and over-long addresses", () => {
    expect(ok(email, "not-an-email")).toBe(false);
    expect(ok(email, `${"a".repeat(250)}@x.com`)).toBe(false);
  });
});

describe("newPassword", () => {
  it("accepts a strong password", () => {
    expect(ok(newPassword, "SecurePass123!")).toBe(true);
  });
  it.each([
    ["too short", "Aa1!"],
    ["no upper", "securepass123!"],
    ["no lower", "SECUREPASS123!"],
    ["no digit", "SecurePass!!!!"],
    ["no special", "SecurePass1234"],
    ["over 72 bytes", `Aa1!${"x".repeat(69)}`],
    ["over 72 bytes via multibyte chars", `Aa1!${"é".repeat(35)}`],
  ])("rejects %s", (_label, pw) => {
    expect(ok(newPassword, pw)).toBe(false);
  });
  it("accepts exactly 72 bytes", () => {
    expect(ok(newPassword, `Aa1!${"x".repeat(68)}`)).toBe(true);
  });
  it("bounds login passwords without enforcing strength", () => {
    expect(ok(existingPassword, "weak")).toBe(true);
    expect(ok(existingPassword, "")).toBe(false);
    expect(ok(existingPassword, "x".repeat(1025))).toBe(false);
  });
});

describe("phone", () => {
  it.each(["+919876543210", "+14155552671", "+4420123"])("accepts %s", (p) => {
    expect(ok(phone, p)).toBe(true);
  });
  it.each([
    "9876543210",
    "+0123456789",
    "+91 98765 43210",
    "+9198765432101234567890",
    "+12345",
  ])("rejects %s", (p) => {
    expect(ok(phone, p)).toBe(false);
  });
});

describe("money", () => {
  it.each([0.01, 1, 499.5, 1234.99, MONEY_MAX])("accepts %s", (v) => {
    expect(ok(money(), v)).toBe(true);
  });
  it.each([
    0,
    -1,
    1.001,
    0.005,
    MONEY_MAX + 0.01,
    1_000_000_000,
    Number.NaN,
    Infinity,
  ])("rejects %s", (v) => {
    expect(ok(money(), v)).toBe(false);
  });
  it("handles float representation of 2-decimal values", () => {
    // 0.1 + 0.2 is 0.30000000000000004: float noise, not a third decimal.
    expect(hasAtMostTwoDecimals(0.1 + 0.2)).toBe(true);
    expect(hasAtMostTwoDecimals(0.301)).toBe(false);
    expect(hasAtMostTwoDecimals(19.99)).toBe(true);
    expect(hasAtMostTwoDecimals(1.15)).toBe(true);
  });
});

describe("pagination", () => {
  const schema = z.object(pagination(50, 20));
  it("coerces query strings and applies defaults", () => {
    expect(schema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(schema.parse({ page: "3", limit: "50" })).toEqual({
      page: 3,
      limit: 50,
    });
  });
  it.each([
    { page: "0" },
    { limit: "51" },
    { limit: "0" },
    { page: "1.5" },
    { page: "abc" },
    { page: "10001" },
  ])("rejects %o", (q) => {
    expect(ok(schema, q)).toBe(false);
  });
});

describe("idParams", () => {
  it("accepts a UUID and rejects anything else", () => {
    expect(ok(idParams, { id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301" })).toBe(
      true,
    );
    expect(ok(idParams, { id: "not-a-uuid" })).toBe(false);
    expect(ok(idParams, { id: "' OR 1=1 --" })).toBe(false);
  });
});

describe("module schemas", () => {
  it("search: rejects impossible dates and an inverted fee range", () => {
    expect(ok(searchDoctorsSchema, { availableDate: "2030-13-01" })).toBe(
      false,
    );
    expect(ok(searchDoctorsSchema, { minFee: "500", maxFee: "100" })).toBe(
      false,
    );
    expect(ok(searchDoctorsSchema, { minFee: "100", maxFee: "100" })).toBe(
      true,
    );
    expect(ok(searchDoctorsSchema, { limit: "999" })).toBe(false);
  });

  it("bookings: only accepts real consultation statuses", () => {
    expect(ok(queryBookingsSchema, { status: "BOGUS" })).toBe(false);
    expect(ok(queryBookingsSchema, { status: "SCHEDULED" })).toBe(true);
  });

  it("doctors: fee must fit Decimal(10,2); specialties bounded and unique", () => {
    const base = {
      licenseNumber: "LIC-1",
      specialties: ["Ayurveda"],
      experienceYears: 3,
      consultationFee: 500,
    };
    expect(ok(createDoctorProfileSchema, base)).toBe(true);
    expect(
      ok(createDoctorProfileSchema, { ...base, consultationFee: 1e9 }),
    ).toBe(false);
    expect(
      ok(createDoctorProfileSchema, { ...base, consultationFee: 10.123 }),
    ).toBe(false);
    expect(
      ok(createDoctorProfileSchema, {
        ...base,
        specialties: ["Ayurveda", "ayurveda"],
      }),
    ).toBe(false);
    expect(
      ok(createDoctorProfileSchema, {
        ...base,
        specialties: Array.from({ length: 21 }, (_, i) => `Spec${i}`),
      }),
    ).toBe(false);
    expect(ok(updateDoctorProfileSchema, {})).toBe(false);
    expect(ok(updateDoctorProfileSchema, { bio: "Hello" })).toBe(true);
  });

  it("availability: startDate must not be after endDate", () => {
    expect(
      ok(querySlotsSchema, {
        startDate: "2026-02-01T00:00:00Z",
        endDate: "2026-01-01T00:00:00Z",
      }),
    ).toBe(false);
    expect(
      ok(querySlotsSchema, {
        startDate: "2026-01-01T00:00:00Z",
        endDate: "2026-02-01T00:00:00Z",
      }),
    ).toBe(true);
  });

  it("prescriptions: bounds medication fields and count", () => {
    const med = {
      name: "Ashwagandha",
      dosage: "500mg",
      frequency: "daily",
      durationDays: 30,
    };
    const base = {
      consultationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      diagnosis: "Stress",
      medications: [med],
    };
    expect(ok(createPrescriptionSchema, base)).toBe(true);
    expect(
      ok(createPrescriptionSchema, {
        ...base,
        medications: [{ ...med, name: "x".repeat(201) }],
      }),
    ).toBe(false);
    expect(
      ok(createPrescriptionSchema, {
        ...base,
        medications: Array(31).fill(med),
      }),
    ).toBe(false);
    expect(
      ok(createPrescriptionSchema, {
        ...base,
        medications: [{ ...med, durationDays: 366 }],
      }),
    ).toBe(false);
    expect(ok(createPrescriptionSchema, { ...base, medications: [] })).toBe(
      false,
    );
  });
});

describe("canonicalJson / computeRequestHash", () => {
  it("is independent of key order at every depth", () => {
    expect(
      canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }),
    ).toBe(canonicalJson({ a: { c: null, d: [1, { y: 2, z: 1 }] }, b: 1 }));
  });
  it("keeps array order significant", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
  it("serialises primitives and dates like JSON.stringify", () => {
    const d = new Date("2026-01-01T00:00:00Z");
    expect(canonicalJson({ d })).toBe(JSON.stringify({ d }));
    expect(canonicalJson("x")).toBe('"x"');
  });
  it("hashes equal bodies equally and different paths differently", () => {
    expect(computeRequestHash("/a", { x: 1, y: 2 })).toBe(
      computeRequestHash("/a", { y: 2, x: 1 }),
    );
    expect(computeRequestHash("/a", { x: 1 })).not.toBe(
      computeRequestHash("/b", { x: 1 }),
    );
    expect(computeRequestHash("/a", undefined)).toBe(
      computeRequestHash("/a", null),
    );
    expect(computeRequestHash("/a", { x: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
