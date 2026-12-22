/**
 * The specialties catalogue (Phase 10): the names to offer as search filters.
 * Reference data that only migrations change, so it is cached for
 * CACHE_DEFAULT_TTL_SEC. Works without Redis.
 *
 * A doctor's own specialties stay free text; the catalogue names are the
 * common ones, and searching by a catalogue name matches case-insensitively.
 */
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { getRedisClient } from "../../config/redis.js";

export const SPECIALTIES_CACHE_KEY = "specialties:v1";

export const specialtySchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
});
export type SpecialtyDto = z.output<typeof specialtySchema>;

export class SpecialtiesService {
  async list(): Promise<SpecialtyDto[]> {
    try {
      const cached = await getRedisClient().get(SPECIALTIES_CACHE_KEY);
      if (cached) return JSON.parse(cached) as SpecialtyDto[];
    } catch (err) {
      logger.warn({ error: err }, "Specialties cache read failed");
    }

    const items = await prisma.specialty.findMany({
      where: { isActive: true },
      select: { slug: true, name: true, description: true },
      orderBy: { name: "asc" },
    });

    try {
      await getRedisClient().setex(
        SPECIALTIES_CACHE_KEY,
        env.CACHE_DEFAULT_TTL_SEC,
        JSON.stringify(items),
      );
    } catch (err) {
      logger.warn({ error: err }, "Specialties cache write failed");
    }
    return items;
  }
}

export const specialtiesService = new SpecialtiesService();
