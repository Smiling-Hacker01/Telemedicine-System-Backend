import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { availabilityController } from "./availability.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { z } from "zod";
import { idParams } from "../../shared/validation/schemas.js";
import { success } from "../../shared/http/response-schemas.js";
import { slotSchema } from "./availability.dto.js";
import {
  bulkCreateSlotsSchema,
  createSlotSchema,
  querySlotsSchema,
  type BulkCreateSlotsInput,
  type CreateSlotInput,
} from "./availability.schemas.js";

const tags = ["Availability"];
const doctorOnly = [authenticateToken, requireRoles([UserRole.DOCTOR])];

const slotResponse = success(z.object({ slot: slotSchema }));
const slotListResponse = success(
  z.object({ slots: z.array(slotSchema), count: z.number().int() }),
);
const bulkResponse = success(
  z.object({
    created: z.number().int(),
    reactivated: z.number().int(),
    skipped: z.number().int(),
    slots: z.array(slotSchema),
  }),
);

export async function availabilityRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Public query slots
  app.get(
    "/",
    {
      schema: {
        tags,
        querystring: querySlotsSchema,
        response: { 200: slotListResponse },
      },
    },
    availabilityController.getSlots,
  );

  app.post<{ Body: CreateSlotInput }>(
    "/",
    {
      schema: {
        tags,
        body: createSlotSchema,
        response: { 201: slotResponse },
      },
      preHandler: doctorOnly,
    },
    availabilityController.createSlot,
  );

  app.post<{ Body: BulkCreateSlotsInput }>(
    "/bulk",
    {
      schema: {
        tags,
        body: bulkCreateSlotsSchema,
        response: { 201: bulkResponse },
      },
      preHandler: doctorOnly,
    },
    availabilityController.bulkCreateSlots,
  );

  app.delete<{ Params: { id: string } }>(
    "/:id",
    {
      schema: { tags, params: idParams, response: { 200: slotResponse } },
      preHandler: doctorOnly,
    },
    availabilityController.cancelSlot,
  );
}
