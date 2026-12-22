import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { consultationsController } from "./consultations.controller.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import { success } from "../../shared/http/response-schemas.js";
import { consultationSchema } from "./consultations.dto.js";
import {
  updateConsultationNotesSchema,
  updateConsultationStatusSchema,
  type UpdateConsultationNotesInput,
  type UpdateConsultationStatusInput,
} from "./consultations.schemas.js";

const tags = ["Consultations"];
const consultationResponse = success(
  z.object({ consultation: consultationSchema }),
);

export async function consultationsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get<{ Params: { id: string } }>(
    "/:id",
    {
      schema: {
        tags,
        params: idParams,
        response: { 200: consultationResponse },
      },
      preHandler: [authenticateToken],
    },
    consultationsController.getConsultation,
  );

  app.patch<{ Params: { id: string }; Body: UpdateConsultationStatusInput }>(
    "/:id/status",
    {
      schema: {
        tags,
        params: idParams,
        body: updateConsultationStatusSchema,
        response: { 200: consultationResponse },
      },
      preHandler: [authenticateToken],
    },
    consultationsController.updateStatus,
  );

  // The assigned doctor's clinical notes (QA-39, decision D7). The doctor
  // check itself is in the service so a refusal is audited.
  app.patch<{ Params: { id: string }; Body: UpdateConsultationNotesInput }>(
    "/:id/notes",
    {
      schema: {
        tags,
        params: idParams,
        body: updateConsultationNotesSchema,
        response: { 200: consultationResponse },
      },
      preHandler: [authenticateToken],
    },
    consultationsController.updateNotes,
  );
}
