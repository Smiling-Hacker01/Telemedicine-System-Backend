import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import { doctorsController } from "./doctors.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import { success } from "../../shared/http/response-schemas.js";
import {
  adminDoctorSchema,
  ownDoctorSchema,
  publicDoctorSchema,
} from "./doctors.dto.js";
import {
  createDoctorProfileSchema,
  updateDoctorProfileSchema,
  verifyDoctorSchema,
  type CreateDoctorProfileInput,
  type UpdateDoctorProfileInput,
  type VerifyDoctorInput,
} from "./doctors.schemas.js";

const tags = ["Doctors"];
const doctorOnly = [authenticateToken, requireRoles([UserRole.DOCTOR])];

const publicDoctorResponse = success(z.object({ doctor: publicDoctorSchema }));
const ownDoctorResponse = success(z.object({ doctor: ownDoctorSchema }));
const adminDoctorResponse = success(z.object({ doctor: adminDoctorSchema }));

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

  // Admin verification endpoint
  app.patch<{ Params: { id: string }; Body: VerifyDoctorInput }>(
    "/:id/verify",
    {
      schema: {
        tags,
        params: idParams,
        body: verifyDoctorSchema,
        response: { 200: adminDoctorResponse },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.ADMIN])],
    },
    doctorsController.verifyDoctor,
  );
}
