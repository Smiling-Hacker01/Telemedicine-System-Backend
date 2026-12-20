import { FastifyRequest, FastifyReply } from "fastify";
import {
  prescriptionsService,
  PrescriptionsService,
} from "./prescriptions.service.js";
import type { CreatePrescriptionInput } from "./prescriptions.schemas.js";
import { requestMeta } from "../../shared/http/request-meta.js";

export class PrescriptionsController {
  constructor(private service: PrescriptionsService = prescriptionsService) {}

  createPrescription = async (
    request: FastifyRequest<{ Body: CreatePrescriptionInput }>,
    reply: FastifyReply,
  ) => {
    const userId = request.user!.userId;
    const prescription = await this.service.createPrescription(
      userId,
      request.body,
      requestMeta(request),
    );

    return reply.status(201).send({
      success: true,
      message: "Medical prescription created and digitally signed successfully",
      data: { prescription },
      correlationId: request.correlationId,
    });
  };

  getPrescription = async (
    request: FastifyRequest<{ Params: { consultationId: string } }>,
    reply: FastifyReply,
  ) => {
    const prescription = await this.service.getPrescriptionByConsultationId(
      request.params.consultationId,
      { userId: request.user!.userId, role: request.user!.role },
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      data: { prescription },
      correlationId: request.correlationId,
    });
  };
}

export const prescriptionsController = new PrescriptionsController();
