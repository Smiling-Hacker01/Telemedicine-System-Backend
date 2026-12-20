import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { prescriptionsController } from "./prescriptions.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { z } from "zod";
import { consultationIdParams } from "../../shared/validation/schemas.js";
import { success } from "../../shared/http/response-schemas.js";
import { prescriptionSchema } from "./prescriptions.dto.js";
import {
  createPrescriptionSchema,
  type CreatePrescriptionInput,
} from "./prescriptions.schemas.js";

const tags = ["Prescriptions"];
const prescriptionResponse = success(
  z.object({ prescription: prescriptionSchema }),
);

export async function prescriptionsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Doctor creates prescription
  app.post<{ Body: CreatePrescriptionInput }>(
    "/",
    {
      schema: {
        tags,
        body: createPrescriptionSchema,
        response: { 201: prescriptionResponse },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.DOCTOR])],
    },
    prescriptionsController.createPrescription,
  );

  // Authenticated user (patient, assigned doctor, admin) reads prescription
  app.get<{ Params: { consultationId: string } }>(
    "/consultation/:consultationId",
    {
      schema: {
        tags,
        params: consultationIdParams,
        response: { 200: prescriptionResponse },
      },
      preHandler: [authenticateToken],
    },
    prescriptionsController.getPrescription,
  );
}
