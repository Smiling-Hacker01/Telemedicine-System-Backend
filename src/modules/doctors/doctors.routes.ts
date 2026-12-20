import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { doctorsController } from "./doctors.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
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

export async function doctorsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Public doctor endpoint
  app.get(
    "/:id",
    { schema: { tags, params: idParams } },
    doctorsController.getDoctorById,
  );

  app.post<{ Body: CreateDoctorProfileInput }>(
    "/profile",
    {
      schema: { tags, body: createDoctorProfileSchema },
      preHandler: doctorOnly,
    },
    doctorsController.createProfile,
  );

  app.get(
    "/me/profile",
    { schema: { tags }, preHandler: doctorOnly },
    doctorsController.getMyProfile,
  );

  app.patch<{ Body: UpdateDoctorProfileInput }>(
    "/me/profile",
    {
      schema: { tags, body: updateDoctorProfileSchema },
      preHandler: doctorOnly,
    },
    doctorsController.updateMyProfile,
  );

  // Admin verification endpoint
  app.patch<{ Params: { id: string }; Body: VerifyDoctorInput }>(
    "/:id/verify",
    {
      schema: { tags, params: idParams, body: verifyDoctorSchema },
      preHandler: [authenticateToken, requireRoles([UserRole.ADMIN])],
    },
    doctorsController.verifyDoctor,
  );
}
