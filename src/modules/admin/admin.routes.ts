import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import { adminController } from "./admin.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import { paginated, success } from "../../shared/http/response-schemas.js";
import {
  adminBookingsQuerySchema,
  adminDoctorsQuerySchema,
  auditQuerySchema,
} from "./admin.schemas.js";
import {
  adminBookingSchema,
  auditLogSchema,
  dashboardSchema,
} from "./admin.dto.js";
import { doctorsController } from "../doctors/doctors.controller.js";
import { adminDoctorSchema } from "../doctors/doctors.dto.js";

const tags = ["Admin"];

export async function adminRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Enforce ADMIN role on all /admin endpoints
  app.addHook("preHandler", authenticateToken);
  app.addHook("preHandler", requireRoles([UserRole.ADMIN]));

  app.get(
    "/analytics",
    { schema: { tags, response: { 200: success(dashboardSchema) } } },
    adminController.getDashboard,
  );
  app.get(
    "/audit-logs",
    {
      schema: {
        tags,
        querystring: auditQuerySchema,
        response: { 200: paginated(auditLogSchema) },
      },
    },
    adminController.getAuditLogs,
  );

  // The verification queue and doctor directory (QA-42).
  app.get(
    "/doctors",
    {
      schema: {
        tags,
        querystring: adminDoctorsQuerySchema,
        response: { 200: paginated(adminDoctorSchema) },
      },
    },
    adminController.listDoctors,
  );

  // Every booking, filterable, without notes (QA-42).
  app.get(
    "/bookings",
    {
      schema: {
        tags,
        querystring: adminBookingsQuerySchema,
        response: { 200: paginated(adminBookingSchema) },
      },
    },
    adminController.listBookings,
  );

  // Any doctor, verified or not, with the account email (QA-14).
  app.get<{ Params: { id: string } }>(
    "/doctors/:id",
    {
      schema: {
        tags,
        params: idParams,
        response: {
          200: success(z.object({ doctor: adminDoctorSchema })),
        },
      },
    },
    doctorsController.getDoctorForAdmin,
  );
}
