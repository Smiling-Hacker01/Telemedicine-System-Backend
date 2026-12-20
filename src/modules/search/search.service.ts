import { Prisma, SlotStatus } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import { env } from "../../config/environment.js";
import { getRedisClient } from "../../config/redis.js";
import { logger } from "../../config/logger.js";
import { zonedDayBounds } from "../../shared/utils/timezone.js";
import { SearchDoctorsInput } from "./search.schemas.js";
import {
  publicDoctorUserSelect,
  toPublicDoctor,
  type PublicDoctorDto,
} from "../doctors/doctors.dto.js";
import { currentSearchVersion, searchCacheKey } from "./search-cache.js";

export interface DoctorSearchResult {
  items: PublicDoctorDto[];
  meta: { page: number; limit: number; total: number; totalPages: number };
}

/** Results that depend on "now" (an availability day) are cached briefly. */
const TIME_SENSITIVE_TTL_SEC = 60;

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
    const cacheKey = version === null ? null : searchCacheKey(version, input);
    if (cacheKey) {
      try {
        const cached = await getRedisClient().get(cacheKey);
        if (cached) return JSON.parse(cached) as DoctorSearchResult;
      } catch (err) {
        logger.warn({ error: err }, "Search cache read failed");
      }
    }

    const where: Prisma.DoctorWhereInput = {
      isVerified: true, // Only verified doctors are public.
    };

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

    let ttl = env.CACHE_DEFAULT_TTL_SEC;
    if (input.availableDate) {
      const window = availabilityWindow(input.availableDate, input.tz, now);
      if (!window) {
        // The day is over everywhere in it: nothing can be booked.
        return { items: [], meta: { page, limit, total: 0, totalPages: 0 } };
      }
      where.availabilitySlots = {
        some: { status: SlotStatus.AVAILABLE, startTime: window },
      };
      ttl = Math.min(ttl, TIME_SENSITIVE_TTL_SEC);
    }

    // The id tie-breaker makes paging stable when sort keys are equal (QA-53).
    const primary: Prisma.DoctorOrderByWithRelationInput =
      input.sortBy === "fee_asc"
        ? { consultationFee: "asc" }
        : input.sortBy === "fee_desc"
          ? { consultationFee: "desc" }
          : input.sortBy === "experience_desc"
            ? { experienceYears: "desc" }
            : { rating: "desc" };

    // One snapshot: see SNAPSHOT_READ.
    const [doctors, total] = await prisma.$transaction(
      [
        prisma.doctor.findMany({
          where,
          skip,
          take: limit,
          orderBy: [primary, { id: "asc" }],
          // Only what the public card shows: no email or personal fields (QA-32).
          include: { user: publicDoctorUserSelect },
        }),
        prisma.doctor.count({ where }),
      ],
      SNAPSHOT_READ,
    );

    // The cache holds the public view only, never raw rows.
    const result: DoctorSearchResult = {
      items: doctors.map(toPublicDoctor),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };

    if (cacheKey) {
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
