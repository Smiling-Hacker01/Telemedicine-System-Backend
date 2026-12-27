import { FastifyRequest, FastifyReply } from "fastify";
import {
  availabilityService,
  AvailabilityService,
} from "./availability.service.js";
import type {
  BulkCreateSlotsInput,
  CreateSlotInput,
  QueryMySlotsInput,
  QuerySlotsInput,
} from "./availability.schemas.js";
import { requestMeta } from "../../shared/http/request-meta.js";

export class AvailabilityController {
  constructor(private service: AvailabilityService = availabilityService) {}

  createSlot = async (
    request: FastifyRequest<{ Body: CreateSlotInput }>,
    reply: FastifyReply,
  ) => {
    const userId = request.user!.userId;
    const slot = await this.service.createSlot(
      userId,
      request.body,
      requestMeta(request),
    );

    return reply.status(201).send({
      success: true,
      message: "Availability slot created successfully",
      data: { slot },
      correlationId: request.correlationId,
    });
  };

  bulkCreateSlots = async (
    request: FastifyRequest<{ Body: BulkCreateSlotsInput }>,
    reply: FastifyReply,
  ) => {
    const userId = request.user!.userId;
    const result = await this.service.bulkCreateSlots(
      userId,
      request.body,
      requestMeta(request),
    );

    return reply.status(201).send({
      success: true,
      message: `Created ${result.created}, re-opened ${result.reactivated} and skipped ${result.skipped} overlapping slots`,
      data: result,
      correlationId: request.correlationId,
    });
  };

  getSlots = async (
    request: FastifyRequest<{ Querystring: QuerySlotsInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.getSlots(request.query);

    return reply.status(200).send({
      success: true,
      data: result.items,
      meta: result.meta,
      correlationId: request.correlationId,
    });
  };

  getMySlots = async (
    request: FastifyRequest<{ Querystring: QueryMySlotsInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.getMySlots(
      request.user!.userId,
      request.query,
    );

    return reply.status(200).send({
      success: true,
      data: result.items,
      meta: result.meta,
      correlationId: request.correlationId,
    });
  };

  cancelSlot = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const userId = request.user!.userId;
    const slot = await this.service.cancelSlot(
      userId,
      request.params.id,
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      message: "Availability slot cancelled successfully",
      data: { slot },
      correlationId: request.correlationId,
    });
  };
}

export const availabilityController = new AvailabilityController();
