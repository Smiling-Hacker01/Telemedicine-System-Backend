import { FastifyRequest, FastifyReply } from "fastify";
import { doctorsService, DoctorsService } from "./doctors.service.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { toAdminDoctor, toOwnDoctor, toPublicDoctor } from "./doctors.dto.js";
import type {
  CreateDoctorProfileInput,
  UpdateDoctorProfileInput,
  VerifyDoctorInput,
} from "./doctors.schemas.js";

export class DoctorsController {
  constructor(private service: DoctorsService = doctorsService) {}

  createProfile = async (
    request: FastifyRequest<{ Body: CreateDoctorProfileInput }>,
    reply: FastifyReply,
  ) => {
    const doctor = await this.service.createProfile(
      request.user!.userId,
      request.body,
      requestMeta(request),
    );

    return reply.status(201).send({
      success: true,
      message: "Doctor profile created successfully",
      data: { doctor: toOwnDoctor(doctor) },
      correlationId: request.correlationId,
    });
  };

  getMyProfile = async (request: FastifyRequest, reply: FastifyReply) => {
    const doctor = await this.service.getProfileByUserId(request.user!.userId);

    return reply.status(200).send({
      success: true,
      data: { doctor: toOwnDoctor(doctor) },
      correlationId: request.correlationId,
    });
  };

  getDoctorById = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const doctor = await this.service.getPublicDoctor(request.params.id);

    return reply.status(200).send({
      success: true,
      data: { doctor: toPublicDoctor(doctor) },
      correlationId: request.correlationId,
    });
  };

  getDoctorForAdmin = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const doctor = await this.service.getDoctorForAdmin(request.params.id);

    return reply.status(200).send({
      success: true,
      data: { doctor: toAdminDoctor(doctor) },
      correlationId: request.correlationId,
    });
  };

  updateMyProfile = async (
    request: FastifyRequest<{ Body: UpdateDoctorProfileInput }>,
    reply: FastifyReply,
  ) => {
    const doctor = await this.service.updateProfile(
      request.user!.userId,
      request.body,
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      message: "Doctor profile updated successfully",
      data: { doctor: toOwnDoctor(doctor) },
      correlationId: request.correlationId,
    });
  };

  verifyDoctor = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: VerifyDoctorInput;
    }>,
    reply: FastifyReply,
  ) => {
    const input = request.body;
    const doctor = await this.service.verifyDoctor(
      request.user!.userId,
      request.params.id,
      input,
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      message: `Doctor status updated to ${input.isVerified ? "verified" : "unverified"}`,
      data: { doctor: toAdminDoctor(doctor) },
      correlationId: request.correlationId,
    });
  };
}

export const doctorsController = new DoctorsController();
