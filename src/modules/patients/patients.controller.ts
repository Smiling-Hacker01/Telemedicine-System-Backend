import type { FastifyReply, FastifyRequest } from "fastify";
import { patientsService, PatientsService } from "./patients.service.js";
import { toPatientProfile } from "./patients.dto.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import type { UpdatePatientProfileInput } from "./patients.schemas.js";

export class PatientsController {
  constructor(private service: PatientsService = patientsService) {}

  getMyProfile = async (request: FastifyRequest, reply: FastifyReply) => {
    const profile = await this.service.getProfile(request.user!.userId);
    return reply.status(200).send({
      success: true,
      data: { profile: toPatientProfile(profile) },
      correlationId: request.correlationId,
    });
  };

  updateMyProfile = async (
    request: FastifyRequest<{ Body: UpdatePatientProfileInput }>,
    reply: FastifyReply,
  ) => {
    const profile = await this.service.updateProfile(
      request.user!.userId,
      request.body,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Profile updated",
      data: { profile: toPatientProfile(profile) },
      correlationId: request.correlationId,
    });
  };
}

export const patientsController = new PatientsController();
