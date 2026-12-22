import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { success } from "../../shared/http/response-schemas.js";
import { specialtiesService, specialtySchema } from "./specialties.service.js";

export async function specialtiesRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Public: the search page shows it before anyone signs in.
  app.get(
    "/",
    {
      schema: {
        tags: ["Search"],
        response: {
          200: success(z.object({ specialties: z.array(specialtySchema) })),
        },
      },
    },
    async (request, reply) =>
      reply.status(200).send({
        success: true as const,
        data: { specialties: await specialtiesService.list() },
        correlationId: request.correlationId,
      }),
  );
}
