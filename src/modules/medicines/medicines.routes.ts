/**
 * The formulary (Phase 12): type-ahead for whoever writes a prescription.
 * The catalogue is a help, not a limit: a prescription may name any medicine.
 */
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { MedicineSystem, Prisma, UserRole } from "@prisma/client";
import { prisma } from "../../config/database.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { success } from "../../shared/http/response-schemas.js";
import { text } from "../../shared/validation/schemas.js";

export const medicineSchema = z.object({
  id: z.string(),
  name: z.string(),
  genericName: z.string().nullable(),
  system: z.nativeEnum(MedicineSystem),
  form: z.string(),
  strength: z.string().nullable(),
});
export type MedicineDto = z.output<typeof medicineSchema>;

export const medicinesQuerySchema = z.object({
  q: text(2, 100),
  system: z.nativeEnum(MedicineSystem).optional(),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

/** `%`, `_` and `\` in the text are searched for as themselves. */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Names that begin with the text first, then those that contain it, then
 * close spellings ("ashwaganda", "paracetmol"), of the name itself before
 * those of an ingredient. The trigram index serves the
 * containing and the similar ones alike.
 */
export async function searchMedicines(query: {
  q: string;
  system?: MedicineSystem;
  limit: number;
}): Promise<MedicineDto[]> {
  const q = query.q.toLowerCase();
  const like = likeEscape(q);
  const inSystem = query.system
    ? Prisma.sql`AND system = ${query.system}::"MedicineSystem"`
    : Prisma.empty;
  return prisma.$queryRaw<MedicineDto[]>`
    SELECT id, name, "genericName", system::text AS system, form, strength
    FROM medicines
    WHERE "isActive"
      AND ("searchText" LIKE ${`%${like}%`} OR ${q} <% "searchText")
      ${inSystem}
    ORDER BY (lower(name) LIKE ${`${like}%`}) DESC,
             ("searchText" LIKE ${`%${like}%`}) DESC,
             word_similarity(${q}, lower(name)) DESC,
             word_similarity(${q}, "searchText") DESC,
             name
    LIMIT ${query.limit}::int`;
}

export async function medicinesRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/",
    {
      schema: {
        tags: ["Prescriptions"],
        querystring: medicinesQuerySchema,
        response: {
          200: success(z.object({ medicines: z.array(medicineSchema) })),
        },
      },
      preHandler: [
        authenticateToken,
        requireRoles([UserRole.DOCTOR, UserRole.ADMIN]),
      ],
    },
    async (request, reply) =>
      reply.status(200).send({
        success: true as const,
        data: { medicines: await searchMedicines(request.query) },
        correlationId: request.correlationId,
      }),
  );
}
