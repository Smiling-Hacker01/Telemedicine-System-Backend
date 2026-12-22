import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import { doctorsController } from "./doctors.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idParams, pagination, uuid } from "../../shared/validation/schemas.js";
import { paginated, success } from "../../shared/http/response-schemas.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import {
  consultationSchema,
  toConsultationDto,
} from "../consultations/consultations.dto.js";
import { patientHistoryService } from "../consultations/patient-history.service.js";
import { ownDoctorSchema, publicDoctorSchema } from "./doctors.dto.js";
import {
  createDoctorProfileSchema,
  updateDoctorProfileSchema,
  type CreateDoctorProfileInput,
  type UpdateDoctorProfileInput,
} from "./doctors.schemas.js";
import { verificationController } from "./verification.controller.js";
import { verificationRequestSchema } from "./verification.dto.js";
import {
  createVerificationRequestSchema,
  updateVerificationRequestSchema,
  type CreateVerificationRequestInput,
  type UpdateVerificationRequestInput,
} from "./verification.schemas.js";

const tags = ["Doctors"];
const doctorOnly = [authenticateToken, requireRoles([UserRole.DOCTOR])];

const publicDoctorResponse = success(z.object({ doctor: publicDoctorSchema }));
const ownDoctorResponse = success(z.object({ doctor: ownDoctorSchema }));

export async function doctorsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Public profile of a verified doctor (QA-14).
  app.get(
    "/:id",
    {
      schema: {
        tags,
        params: idParams,
        response: { 200: publicDoctorResponse },
      },
    },
    doctorsController.getDoctorById,
  );

  app.post<{ Body: CreateDoctorProfileInput }>(
    "/profile",
    {
      schema: {
        tags,
        body: createDoctorProfileSchema,
        response: { 201: ownDoctorResponse },
      },
      preHandler: doctorOnly,
    },
    doctorsController.createProfile,
  );

  app.get(
    "/me/profile",
    {
      schema: { tags, response: { 200: ownDoctorResponse } },
      preHandler: doctorOnly,
    },
    doctorsController.getMyProfile,
  );

  app.patch<{ Body: UpdateDoctorProfileInput }>(
    "/me/profile",
    {
      schema: {
        tags,
        body: updateDoctorProfileSchema,
        response: { 200: ownDoctorResponse },
      },
      preHandler: doctorOnly,
    },
    doctorsController.updateMyProfile,
  );

  // Self-verification (Phase 9): the doctor's side of the review.
  const requestResponse = success(
    z.object({ request: verificationRequestSchema }),
  );
  app.post<{ Body: CreateVerificationRequestInput }>(
    "/me/verification-requests",
    {
      schema: {
        tags,
        body: createVerificationRequestSchema,
        response: { 201: requestResponse },
      },
      preHandler: doctorOnly,
    },
    verificationController.create,
  );
  app.get(
    "/me/verification-requests",
    {
      schema: {
        tags,
        response: {
          200: success(
            z.object({ requests: z.array(verificationRequestSchema) }),
          ),
        },
      },
      preHandler: doctorOnly,
    },
    verificationController.listOwn,
  );
  app.get<{ Params: { id: string } }>(
    "/me/verification-requests/:id",
    {
      schema: { tags, params: idParams, response: { 200: requestResponse } },
      preHandler: doctorOnly,
    },
    verificationController.getOwn,
  );
  app.patch<{ Params: { id: string }; Body: UpdateVerificationRequestInput }>(
    "/me/verification-requests/:id",
    {
      schema: {
        tags,
        params: idParams,
        body: updateVerificationRequestSchema,
        response: { 200: requestResponse },
      },
      preHandler: doctorOnly,
    },
    verificationController.update,
  );
  app.post<{ Params: { id: string } }>(
    "/me/verification-requests/:id/submit",
    {
      schema: { tags, params: idParams, response: { 200: requestResponse } },
      preHandler: doctorOnly,
    },
    verificationController.submit,
  );

  // This doctor's own consultations with a patient (Phase 11, D11).
  app.get(
    "/me/patients/:patientId/history",
    {
      schema: {
        tags,
        params: z.object({ patientId: uuid("patientId") }),
        querystring: z.object(pagination(50, 20)),
        response: { 200: paginated(consultationSchema) },
      },
      preHandler: doctorOnly,
    },
    async (request, reply) => {
      const { items, meta } = await patientHistoryService.getForDoctor(
        { userId: request.user!.userId, role: request.user!.role },
        request.params.patientId,
        request.query,
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data: items.map((c) => toConsultationDto(c)),
        meta,
        correlationId: request.correlationId,
      });
    },
  );
}
