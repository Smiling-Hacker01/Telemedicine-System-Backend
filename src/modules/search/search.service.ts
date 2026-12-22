import { Prisma, SlotStatus } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import { TX_LIMITS } from "../../shared/db/transaction-retry.js";
import { env } from "../../config/environment.js";
import { getRedisClient } from "../../config/redis.js";
import { logger } from "../../config/logger.js";
import { zonedDayBounds } from "../../shared/utils/timezone.js";
import { PUBLIC_DOCTOR } from "../doctors/doctors.repository.js";
import { SearchDoctorsInput } from "./search.schemas.js";
import {
  publicDoctorUserSelect,
  toPublicDoctor,
} from "../doctors/doctors.dto.js";
import type { DoctorSearchCard, NextAvailableSlot } from "./search.dto.js";
import { currentSearchVersion, searchCacheKey } from "./search-cache.js";

export interface DoctorSearchResult {
  items: DoctorSearchCard[];
  meta: { page: number; limit: number; total: number; totalPages: number };
}

/** Every card shows the next open slot, so results depend on "now". */
const TIME_SENSITIVE_TTL_SEC = 60;
/** Part of the cache key: raise it when the shape of a cached result changes. */
const RESULT_SHAPE = 2;

/**
 * How long a page may be cached: briefly, and never past the start of a slot
 * it shows as available.
 */
export function searchTtlSec(items: DoctorSearchCard[], now: Date): number {
  const starts = items.flatMap((d) =>
    d.nextAvailableSlot ? [Date.parse(d.nextAvailableSlot.startTime)] : [],
  );
  const untilFirst = Math.floor((Math.min(...starts) - now.getTime()) / 1000);
  return Math.min(
    env.CACHE_DEFAULT_TTL_SEC,
    TIME_SENSITIVE_TTL_SEC,
    untilFirst,
  );
}

/**
 * The first open slot of each doctor inside the window, in one query: the
 * LATERAL subquery is one index probe per doctor on
 * (doctorId, status, startTime).
 */
async function nextOpenSlots(
  tx: Prisma.TransactionClient,
  doctorIds: string[],
  window: { gte: Date; lt?: Date },
): Promise<Map<string, NextAvailableSlot>> {
  if (doctorIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<
    Array<{ doctorId: string; id: string; startTime: Date; endTime: Date }>
  >`
    SELECT d.id AS "doctorId", s.id, s."startTime", s."endTime"
    FROM unnest(${doctorIds}::uuid[]) AS d(id)
    CROSS JOIN LATERAL (
      SELECT id, "startTime", "endTime"
      FROM availability_slots
      WHERE "doctorId" = d.id
        AND status = 'AVAILABLE'
        AND "startTime" >= ${window.gte}::timestamptz
        AND (${window.lt ?? null}::timestamptz IS NULL
             OR "startTime" < ${window.lt ?? null}::timestamptz)
      ORDER BY "startTime"
      LIMIT 1
    ) AS s`;
  return new Map(
    rows.map((r) => [
      r.doctorId,
      {
        id: r.id,
        startTime: r.startTime.toISOString(),
        endTime: r.endTime.toISOString(),
      },
    ]),
  );
}

const normalize = (s: string) => s.trim().toLowerCase();

/**
 * Where to look for an open slot: the requested calendar day in `tz`, never
 * earlier than now (QA-32c). Null when the whole day is already over.
 */
export function availabilityWindow(
  date: string,
  tz: string,
  now: Date = new Date(),
): { gte: Date; lt: Date } | null {
  const { start, end } = zonedDayBounds(date, tz);
  const from = start > now ? start : now;
  return from < end ? { gte: from, lt: end } : null;
}

export class SearchService {
  async searchDoctors(
    input: SearchDoctorsInput,
    now: Date = new Date(),
  ): Promise<DoctorSearchResult> {
    const page = input.page || 1;
    const limit = input.limit || 20;
    const skip = (page - 1) * limit;

    const version = await currentSearchVersion();
    const cacheKey =
      version === null
        ? null
        : searchCacheKey(version, { shape: RESULT_SHAPE, input });
    if (cacheKey) {
      try {
        const cached = await getRedisClient().get(cacheKey);
        if (cached) return JSON.parse(cached) as DoctorSearchResult;
      } catch (err) {
        logger.warn({ error: err }, "Search cache read failed");
      }
    }

    const where: Prisma.DoctorWhereInput = { ...PUBLIC_DOCTOR };

    // Case-insensitive, via the trigger-maintained normalised column (QA-32d).
    if (input.specialty) {
      where.specialtiesNormalized = { has: normalize(input.specialty) };
    }

    if (input.minFee !== undefined || input.maxFee !== undefined) {
      where.consultationFee = {
        gte:
          input.minFee !== undefined
            ? new Prisma.Decimal(input.minFee)
            : undefined,
        lte:
          input.maxFee !== undefined
            ? new Prisma.Decimal(input.maxFee)
            : undefined,
      };
    }

    if (input.minRating !== undefined) {
      where.rating = { gte: new Prisma.Decimal(input.minRating) };
    }

    if (input.minExperience !== undefined) {
      where.experienceYears = { gte: input.minExperience };
    }

    if (input.query) {
      where.OR = [
        { bio: { contains: input.query, mode: "insensitive" } },
        { specialtiesNormalized: { has: normalize(input.query) } },
        {
          user: {
            profile: {
              OR: [
                { firstName: { contains: input.query, mode: "insensitive" } },
                { lastName: { contains: input.query, mode: "insensitive" } },
              ],
            },
          },
        },
      ];
    }

    // The card shows the next slot from now on, or on the requested day.
    let slotWindow: { gte: Date; lt?: Date } = { gte: now };
    if (input.availableDate) {
      const window = availabilityWindow(input.availableDate, input.tz, now);
      if (!window) {
        // The day is over everywhere in it: nothing can be booked.
        return { items: [], meta: { page, limit, total: 0, totalPages: 0 } };
      }
      where.availabilitySlots = {
        some: { status: SlotStatus.AVAILABLE, startTime: window },
      };
      slotWindow = window;
    }

    // The id tie-breaker makes paging stable when sort keys are equal (QA-53).
    const primary: Prisma.DoctorOrderByWithRelationInput =
      input.sortBy === "fee_asc"
        ? { consultationFee: "asc" }
        : input.sortBy === "fee_desc"
          ? { consultationFee: "desc" }
          : input.sortBy === "experience_desc"
            ? { experienceYears: "desc" }
            : // Doctors nobody has reviewed yet come after the rated ones.
              { rating: { sort: "desc", nulls: "last" } };

    // One snapshot: see SNAPSHOT_READ.
    const { doctors, total, nextSlots } = await prisma.$transaction(
      async (tx) => {
        const doctors = await tx.doctor.findMany({
          where,
          skip,
          take: limit,
          orderBy: [primary, { id: "asc" }],
          // Only what the public card shows: no email or personal fields (QA-32).
          include: { user: publicDoctorUserSelect },
        });
        return {
          doctors,
          total: await tx.doctor.count({ where }),
          nextSlots: await nextOpenSlots(
            tx,
            doctors.map((d) => d.id),
            slotWindow,
          ),
        };
      },
      { ...SNAPSHOT_READ, ...TX_LIMITS },
    );

    // The cache holds the public view only, never raw rows.
    const result: DoctorSearchResult = {
      items: doctors.map((d) => ({
        ...toPublicDoctor(d),
        nextAvailableSlot: nextSlots.get(d.id) ?? null,
      })),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };

    const ttl = searchTtlSec(result.items, now);
    if (cacheKey && ttl > 0) {
      try {
        await getRedisClient().setex(cacheKey, ttl, JSON.stringify(result));
      } catch (err) {
        logger.warn({ error: err }, "Search cache write failed");
      }
    }

    return result;
  }
}

export const searchService = new SearchService();
