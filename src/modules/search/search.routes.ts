import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { searchController } from "./search.controller.js";
import { searchDoctorsSchema } from "./search.schemas.js";
import { paginated } from "../../shared/http/response-schemas.js";
import { publicDoctorSchema } from "../doctors/doctors.dto.js";

export async function searchRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Public search endpoint: verified doctors, public fields only (QA-32).
  app.get(
    "/doctors",
    {
      schema: {
        tags: ["Search"],
        querystring: searchDoctorsSchema,
        response: { 200: paginated(publicDoctorSchema) },
      },
    },
    searchController.searchDoctors,
  );
}
