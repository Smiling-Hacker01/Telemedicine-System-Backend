import { FastifyRequest, FastifyReply } from "fastify";
import {
  consultationsService,
  ConsultationsService,
} from "./consultations.service.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { toConsultationDto } from "./consultations.dto.js";
import type {
  UpdateConsultationNotesInput,
  UpdateConsultationStatusInput,
} from "./consultations.schemas.js";

function viewer(request: FastifyRequest) {
  return { userId: request.user!.userId, role: request.user!.role };
}

export class ConsultationsController {
  constructor(private service: ConsultationsService = consultationsService) {}

  updateStatus = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: UpdateConsultationStatusInput;
    }>,
    reply: FastifyReply,
  ) => {
    const input = request.body;
    const updated = await this.service.updateStatus(
      request.params.id,
      viewer(request),
      input,
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      message: `Consultation status transitioned to ${input.status}`,
      data: { consultation: toConsultationDto(updated) },
      correlationId: request.correlationId,
    });
  };

  updateNotes = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: UpdateConsultationNotesInput;
    }>,
    reply: FastifyReply,
  ) => {
    const updated = await this.service.updateClinicalNotes(
      request.params.id,
      viewer(request),
      request.body,
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      message: "Clinical notes saved",
      data: { consultation: toConsultationDto(updated) },
      correlationId: request.correlationId,
    });
  };

  getConsultation = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.getConsultation(
      request.params.id,
      viewer(request),
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      data: { consultation: toConsultationDto(consultation) },
      correlationId: request.correlationId,
    });
  };
}

export const consultationsController = new ConsultationsController();
