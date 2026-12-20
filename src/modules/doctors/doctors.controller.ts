import { FastifyRequest, FastifyReply } from "fastify";
import { doctorsService, DoctorsService } from "./doctors.service.js";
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
    const userId = request.user!.userId;
    const doctor = await this.service.createProfile(
      userId,
      request.body,
      request.ip,
      request.headers["user-agent"],
      request.correlationId,
    );

    return reply.status(201).send({
      success: true,
      message: "Doctor profile created successfully",
      data: { doctor },
      correlationId: request.correlationId,
    });
  };

  getMyProfile = async (request: FastifyRequest, reply: FastifyReply) => {
    const userId = request.user!.userId;
    const doctor = await this.service.getProfileByUserId(userId);

    return reply.status(200).send({
      success: true,
      data: { doctor },
      correlationId: request.correlationId,
    });
  };

  getDoctorById = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const doctor = await this.service.getDoctorById(request.params.id);

    return reply.status(200).send({
      success: true,
      data: { doctor },
      correlationId: request.correlationId,
    });
  };

  updateMyProfile = async (
    request: FastifyRequest<{ Body: UpdateDoctorProfileInput }>,
    reply: FastifyReply,
  ) => {
    const userId = request.user!.userId;
    const doctor = await this.service.updateProfile(userId, request.body);

    return reply.status(200).send({
      success: true,
      message: "Doctor profile updated successfully",
      data: { doctor },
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
    const adminId = request.user!.userId;
    const input = request.body;
    const doctor = await this.service.verifyDoctor(
      adminId,
      request.params.id,
      input,
    );

    return reply.status(200).send({
      success: true,
      message: `Doctor status updated to ${input.isVerified ? "verified" : "unverified"}`,
      data: { doctor },
      correlationId: request.correlationId,
    });
  };
}

export const doctorsController = new DoctorsController();
