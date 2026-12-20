import { FastifyRequest, FastifyReply } from "fastify";
import {
  consultationsService,
  ConsultationsService,
} from "./consultations.service.js";
import type { UpdateConsultationStatusInput } from "./consultations.schemas.js";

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
      {
        userId: request.user!.userId,
        role: request.user!.role,
      },
      input,
      {
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"],
        correlationId: request.correlationId,
      },
    );

    return reply.status(200).send({
      success: true,
      message: `Consultation status transitioned to ${input.status}`,
      data: { consultation: updated },
      correlationId: request.correlationId,
    });
  };

  getConsultation = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.getConsultation(request.params.id, {
      userId: request.user!.userId,
      role: request.user!.role,
    });

    return reply.status(200).send({
      success: true,
      data: { consultation },
      correlationId: request.correlationId,
    });
  };
}

export const consultationsController = new ConsultationsController();
