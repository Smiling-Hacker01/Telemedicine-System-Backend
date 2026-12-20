import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { consultationsController } from "./consultations.controller.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import {
  updateConsultationStatusSchema,
  type UpdateConsultationStatusInput,
} from "./consultations.schemas.js";

const tags = ["Consultations"];

export async function consultationsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get<{ Params: { id: string } }>(
    "/:id",
    { schema: { tags, params: idParams }, preHandler: [authenticateToken] },
    consultationsController.getConsultation,
  );

  app.patch<{ Params: { id: string }; Body: UpdateConsultationStatusInput }>(
    "/:id/status",
    {
      schema: { tags, params: idParams, body: updateConsultationStatusSchema },
      preHandler: [authenticateToken],
    },
    consultationsController.updateStatus,
  );
}
