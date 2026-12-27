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
import { paginated, success } from "../../shared/http/response-schemas.js";
import { slotSchema } from "./availability.dto.js";
import { scheduleTemplatesController } from "./templates.controller.js";
import { scheduleTemplateSchema, templateSyncSchema } from "./templates.dto.js";
import {
  createTemplateSchema,
  updateTemplateSchema,
  type CreateTemplateInput,
  type UpdateTemplateInput,
} from "./templates.schemas.js";
import {
  bulkCreateSlotsSchema,
  createSlotSchema,
  queryMySlotsSchema,
  querySlotsSchema,
  type BulkCreateSlotsInput,
  type CreateSlotInput,
  type QueryMySlotsInput,
} from "./availability.schemas.js";

const tags = ["Availability"];
const doctorOnly = [authenticateToken, requireRoles([UserRole.DOCTOR])];

const slotResponse = success(z.object({ slot: slotSchema }));
const slotListResponse = paginated(slotSchema);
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

  // The caller's own slots, whatever their verification state.
  app.get<{ Querystring: QueryMySlotsInput }>(
    "/mine",
    {
      schema: {
        tags,
        querystring: queryMySlotsSchema,
        response: { 200: slotListResponse },
      },
      preHandler: doctorOnly,
    },
    availabilityController.getMySlots,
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

  // Weekly templates (Phase 10): the worker keeps two weeks of slots open.
  app.get(
    "/templates",
    {
      schema: {
        tags,
        response: {
          200: success(
            z.object({ templates: z.array(scheduleTemplateSchema) }),
          ),
        },
      },
      preHandler: doctorOnly,
    },
    scheduleTemplatesController.list,
  );
  const templateResponse = success(
    z.object({ template: scheduleTemplateSchema, slots: templateSyncSchema }),
  );
  app.post<{ Body: CreateTemplateInput }>(
    "/templates",
    {
      schema: {
        tags,
        body: createTemplateSchema,
        response: { 201: templateResponse },
      },
      preHandler: doctorOnly,
    },
    scheduleTemplatesController.create,
  );
  app.patch<{ Params: { id: string }; Body: UpdateTemplateInput }>(
    "/templates/:id",
    {
      schema: {
        tags,
        params: idParams,
        body: updateTemplateSchema,
        response: { 200: templateResponse },
      },
      preHandler: doctorOnly,
    },
    scheduleTemplatesController.update,
  );
  app.delete<{ Params: { id: string } }>(
    "/templates/:id",
    {
      schema: { tags, params: idParams, response: { 200: templateResponse } },
      preHandler: doctorOnly,
    },
    scheduleTemplatesController.remove,
  );
}
