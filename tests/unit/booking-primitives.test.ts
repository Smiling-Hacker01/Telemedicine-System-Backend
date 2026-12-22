/**
 * Pure building blocks of Phase 3: the transaction-retry classifier and loop,
 * booking references, and bulk slot windows.
 */
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import {
  isRetryableTransactionError,
  isTransientDatabaseError,
  isUniqueViolation,
  withTransactionRetry,
} from "../../src/shared/db/transaction-retry.js";
import {
  CROCKFORD_ALPHABET,
  randomCrockford,
} from "../../src/shared/utils/random.js";
import { generateBookingReference } from "../../src/modules/bookings/bookings.repository.js";
import { AvailabilityService } from "../../src/modules/availability/availability.service.js";

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError("x", {
    code,
    clientVersion: "test",
    meta,
  });

describe("isRetryableTransactionError (QA-26)", () => {
  it.each([
    ["P2034", undefined, true],
    ["P2024", undefined, true],
    ["P2028", undefined, true],
    ["P2010", { code: "40001" }, true],
    ["P2010", { code: "40P01" }, true],
    ["P2010", { code: "23505" }, false],
    ["P2010", undefined, false],
    ["P2002", { target: ["bookingReference"] }, false],
    ["P2025", undefined, false],
  ])("%s %j -> %s", (code, meta, expected) => {
    expect(isRetryableTransactionError(known(code, meta))).toBe(expected);
  });

  it("never matches on message text", () => {
    expect(
      isRetryableTransactionError(
        new Error("could not serialize access due to concurrent update 40001"),
      ),
    ).toBe(false);
    expect(isRetryableTransactionError(undefined)).toBe(false);
    expect(isRetryableTransactionError("40001")).toBe(false);
  });
});

describe("isTransientDatabaseError", () => {
  it("is true only for pool and transaction timeouts", () => {
    expect(isTransientDatabaseError(known("P2024"))).toBe(true);
    expect(isTransientDatabaseError(known("P2028"))).toBe(true);
    expect(isTransientDatabaseError(known("P2034"))).toBe(false);
    expect(isTransientDatabaseError(new Error("P2028"))).toBe(false);
  });
});

describe("isUniqueViolation", () => {
  it("matches P2002 and an optional column, array or string target", () => {
    expect(isUniqueViolation(known("P2002", { target: ["a", "b"] }))).toBe(
      true,
    );
    expect(
      isUniqueViolation(
        known("P2002", { target: ["bookingReference"] }),
        "bookingReference",
      ),
    ).toBe(true);
    expect(
      isUniqueViolation(
        known("P2002", { target: "consultations_activeSlotId_key" }),
        "activeSlotId",
      ),
    ).toBe(true);
    expect(
      isUniqueViolation(known("P2002", { target: ["email"] }), "activeSlotId"),
    ).toBe(false);
    expect(isUniqueViolation(known("P2002"), "x")).toBe(false);
    expect(isUniqueViolation(known("P2034"))).toBe(false);
    expect(isUniqueViolation(new Error("P2002"))).toBe(false);
  });
});

describe("withTransactionRetry", () => {
  const sleep = vi.fn(async () => {});

  it("returns the first success and passes the attempt number", async () => {
    const fn = vi
      .fn<(n: number) => Promise<string>>()
      .mockRejectedValueOnce(known("P2034"))
      .mockResolvedValueOnce("ok");
    await expect(withTransactionRetry(fn, { sleep })).resolves.toBe("ok");
    expect(fn.mock.calls.map((c) => c[0])).toEqual([1, 2]);
  });

  it("does not retry other errors", async () => {
    const boom = new Error("boom");
    const fn = vi.fn(async () => {
      throw boom;
    });
    await expect(withTransactionRetry(fn, { sleep })).rejects.toBe(boom);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries extra errors chosen by retryIf", async () => {
    const collision = known("P2002", { target: ["bookingReference"] });
    const fn = vi
      .fn<() => Promise<number>>()
      .mockRejectedValueOnce(collision)
      .mockResolvedValueOnce(7);
    await expect(
      withTransactionRetry(fn, {
        sleep,
        retryIf: (e) => isUniqueViolation(e, "bookingReference"),
      }),
    ).resolves.toBe(7);
  });

  it("stops after `attempts` and throws what onExhausted returns", async () => {
    const fn = vi.fn(async () => {
      throw known("P2034");
    });
    const mapped = new Error("mapped");
    await expect(
      withTransactionRetry(fn, {
        attempts: 4,
        sleep,
        onExhausted: () => mapped,
      }),
    ).rejects.toBe(mapped);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it("rethrows the last error when there is no onExhausted", async () => {
    const err = known("P2034");
    await expect(
      withTransactionRetry(
        async () => {
          throw err;
        },
        { attempts: 2, sleep },
      ),
    ).rejects.toBe(err);
  });

  it("backs off with growing jittered delays", async () => {
    const delays: number[] = [];
    await withTransactionRetry(
      async (n) => {
        if (n < 4) throw known("P2034");
        return n;
      },
      { attempts: 4, sleep: async (ms) => void delays.push(ms) },
    );
    expect(delays).toHaveLength(3);
    delays.forEach((d, i) => {
      const base = 50 * (i + 1);
      expect(d).toBeGreaterThanOrEqual(base / 2);
      expect(d).toBeLessThan(base * 1.5);
    });
  });
});

describe("booking references (QA-46)", () => {
  it("are AMR-<UTC date>-<8 Crockford chars>", () => {
    const ref = generateBookingReference(new Date("2026-12-20T23:59:59Z"));
    expect(ref).toMatch(/^AMR-20261220-[0-9A-HJKMNP-TV-Z]{8}$/);
  });

  it("use the whole alphabet and no ambiguous letters", () => {
    expect(CROCKFORD_ALPHABET).toHaveLength(32);
    expect(CROCKFORD_ALPHABET).not.toMatch(/[ILOU]/);
    const seen = new Set(randomCrockford(20_000));
    expect(seen.size).toBe(32);
  });

  it("do not repeat across many draws", () => {
    const refs = new Set(
      Array.from({ length: 5000 }, () => generateBookingReference()),
    );
    expect(refs.size).toBe(5000);
  });
});

describe("AvailabilityService.bulkWindows", () => {
  const input = {
    date: "2030-01-15",
    startHour: 9,
    endHour: 11,
    slotDurationMinutes: 30,
    bufferMinutes: 10,
    timezone: "UTC",
  };

  it("lays out back-to-back windows with buffers that fit before endHour", () => {
    const w = AvailabilityService.bulkWindows(
      input,
      new Date("2030-01-01T00:00:00Z"),
    );
    expect(w.map((x) => x.startTime.toISOString().slice(11, 16))).toEqual([
      "09:00",
      "09:40",
      "10:20",
    ]);
    for (const x of w) {
      expect(x.endTime.getTime() - x.startTime.getTime()).toBe(30 * 60_000);
    }
  });

  it("drops windows that already started", () => {
    const w = AvailabilityService.bulkWindows(
      input,
      new Date("2030-01-15T09:40:00Z"),
    );
    expect(w.map((x) => x.startTime.toISOString().slice(11, 16))).toEqual([
      "10:20",
    ]);
  });

  it("returns nothing when no window fits", () => {
    expect(
      AvailabilityService.bulkWindows(
        { ...input, startHour: 10, endHour: 10 },
        new Date("2030-01-01T00:00:00Z"),
      ),
    ).toEqual([]);
  });
});
