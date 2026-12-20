import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { searchController } from "./search.controller.js";
import { searchDoctorsSchema } from "./search.schemas.js";

export async function searchRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Public search endpoint
  app.get(
    "/doctors",
    { schema: { tags: ["Search"], querystring: searchDoctorsSchema } },
    searchController.searchDoctors,
  );
}
