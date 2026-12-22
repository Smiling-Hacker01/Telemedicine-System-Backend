import type { FastifyReply, FastifyRequest } from "fastify";
import {
  scheduleTemplatesService,
  ScheduleTemplatesService,
} from "./templates.service.js";
import { toScheduleTemplate } from "./templates.dto.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import type {
  CreateTemplateInput,
  UpdateTemplateInput,
} from "./templates.schemas.js";

export class ScheduleTemplatesController {
  constructor(
    private service: ScheduleTemplatesService = scheduleTemplatesService,
  ) {}

  list = async (request: FastifyRequest, reply: FastifyReply) => {
    const templates = await this.service.list(request.user!.userId);
    return reply.status(200).send({
      success: true,
      data: { templates: templates.map(toScheduleTemplate) },
      correlationId: request.correlationId,
    });
  };

  create = async (
    request: FastifyRequest<{ Body: CreateTemplateInput }>,
    reply: FastifyReply,
  ) => {
    const { template, slots } = await this.service.create(
      request.user!.userId,
      request.body,
      requestMeta(request),
    );
    return reply.status(201).send({
      success: true,
      message: "Schedule template created",
      data: { template: toScheduleTemplate(template), slots },
      correlationId: request.correlationId,
    });
  };

  update = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: UpdateTemplateInput;
    }>,
    reply: FastifyReply,
  ) => {
    const { template, slots } = await this.service.update(
      request.user!.userId,
      request.params.id,
      request.body,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Schedule template updated",
      data: { template: toScheduleTemplate(template), slots },
      correlationId: request.correlationId,
    });
  };

  remove = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const { template, slots } = await this.service.remove(
      request.user!.userId,
      request.params.id,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Schedule template deleted. Booked slots are unchanged.",
      data: { template: toScheduleTemplate(template), slots },
      correlationId: request.correlationId,
    });
  };
}

export const scheduleTemplatesController = new ScheduleTemplatesController();
