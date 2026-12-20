import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { availabilityController } from "./availability.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import {
  bulkCreateSlotsSchema,
  createSlotSchema,
  querySlotsSchema,
  type BulkCreateSlotsInput,
  type CreateSlotInput,
} from "./availability.schemas.js";

const tags = ["Availability"];
const doctorOnly = [authenticateToken, requireRoles([UserRole.DOCTOR])];

export async function availabilityRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Public query slots
  app.get(
    "/",
    { schema: { tags, querystring: querySlotsSchema } },
    availabilityController.getSlots,
  );

  app.post<{ Body: CreateSlotInput }>(
    "/",
    { schema: { tags, body: createSlotSchema }, preHandler: doctorOnly },
    availabilityController.createSlot,
  );

  app.post<{ Body: BulkCreateSlotsInput }>(
    "/bulk",
    { schema: { tags, body: bulkCreateSlotsSchema }, preHandler: doctorOnly },
    availabilityController.bulkCreateSlots,
  );

  app.delete<{ Params: { id: string } }>(
    "/:id",
    { schema: { tags, params: idParams }, preHandler: doctorOnly },
    availabilityController.cancelSlot,
  );
}
