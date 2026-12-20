import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { prescriptionsController } from "./prescriptions.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { consultationIdParams } from "../../shared/validation/schemas.js";
import {
  createPrescriptionSchema,
  type CreatePrescriptionInput,
} from "./prescriptions.schemas.js";

const tags = ["Prescriptions"];

export async function prescriptionsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Doctor creates prescription
  app.post<{ Body: CreatePrescriptionInput }>(
    "/",
    {
      schema: { tags, body: createPrescriptionSchema },
      preHandler: [authenticateToken, requireRoles([UserRole.DOCTOR])],
    },
    prescriptionsController.createPrescription,
  );

  // Authenticated user (patient, assigned doctor, admin) reads prescription
  app.get<{ Params: { consultationId: string } }>(
    "/consultation/:consultationId",
    {
      schema: { tags, params: consultationIdParams },
      preHandler: [authenticateToken],
    },
    prescriptionsController.getPrescription,
  );
}
