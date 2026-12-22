import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import { patientsController } from "./patients.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { success } from "../../shared/http/response-schemas.js";
import { patientProfileSchema } from "./patients.dto.js";
import {
  updatePatientProfileSchema,
  type UpdatePatientProfileInput,
} from "./patients.schemas.js";

const tags = ["Patients"];
const patientOnly = [authenticateToken, requireRoles([UserRole.PATIENT])];
const profileResponse = success(z.object({ profile: patientProfileSchema }));

export async function patientsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/me/profile",
    {
      schema: { tags, response: { 200: profileResponse } },
      preHandler: patientOnly,
    },
    patientsController.getMyProfile,
  );

  app.patch<{ Body: UpdatePatientProfileInput }>(
    "/me/profile",
    {
      schema: {
        tags,
        body: updatePatientProfileSchema,
        response: { 200: profileResponse },
      },
      preHandler: patientOnly,
    },
    patientsController.updateMyProfile,
  );
}
