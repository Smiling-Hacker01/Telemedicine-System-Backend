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
  adminResetMfaSchema,
  adminUserActionSchema,
  adminUsersQuerySchema,
  auditQuerySchema,
  type AdminResetMfaInput,
  type AdminUserActionInput,
  type AdminUsersQueryInput,
} from "./admin.schemas.js";
import {
  adminBookingSchema,
  adminUserSchema,
  auditLogSchema,
  dashboardSchema,
} from "./admin.dto.js";
import { verificationController } from "../doctors/verification.controller.js";
import { adminVerificationRequestSchema } from "../doctors/verification.dto.js";
import {
  adminVerificationQuerySchema,
  approveVerificationSchema,
  rejectVerificationSchema,
  revokeVerificationSchema,
  type AdminVerificationQueryInput,
  type ApproveVerificationInput,
  type RejectVerificationInput,
  type RevokeVerificationInput,
} from "../doctors/verification.schemas.js";
import { doctorsController } from "../doctors/doctors.controller.js";
import { adminDoctorSchema } from "../doctors/doctors.dto.js";
import { adminMoneyRoutes } from "../payments/money.routes.js";
import { adminReviewRoutes } from "../reviews/reviews.routes.js";
import { adminInsightRoutes } from "./insight.routes.js";

const tags = ["Admin"];

export async function adminRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Every /admin endpoint needs an MFA-verified ADMIN session. Checked on
  // request, before the body is parsed or validated, so a caller who isn't
  // an admin learns nothing from validation errors.
  app.addHook("onRequest", authenticateToken);
  app.addHook("onRequest", requireRoles([UserRole.ADMIN]));

  // Payments, refunds, disputes and payouts (Phase 12); the hooks apply.
  await fastify.register(adminMoneyRoutes);
  // Review moderation and insight (Phase 13).
  await fastify.register(adminReviewRoutes);
  await fastify.register(adminInsightRoutes);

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

  // ---- doctor verification queue (Phase 9) --------------------------------
  const requestResponse = success(
    z.object({ request: adminVerificationRequestSchema }),
  );
  type Id = { Params: { id: string } };

  app.get<{ Querystring: AdminVerificationQueryInput }>(
    "/verification-requests",
    {
      schema: {
        tags,
        querystring: adminVerificationQuerySchema,
        response: { 200: paginated(adminVerificationRequestSchema) },
      },
    },
    verificationController.listForAdmin,
  );
  app.get<Id>(
    "/verification-requests/:id",
    {
      schema: { tags, params: idParams, response: { 200: requestResponse } },
    },
    verificationController.getForAdmin,
  );
  app.post<Id & { Body: ApproveVerificationInput }>(
    "/verification-requests/:id/approve",
    {
      schema: {
        tags,
        params: idParams,
        body: approveVerificationSchema,
        response: { 200: requestResponse },
      },
    },
    verificationController.approve,
  );
  app.post<Id & { Body: RejectVerificationInput }>(
    "/verification-requests/:id/reject",
    {
      schema: {
        tags,
        params: idParams,
        body: rejectVerificationSchema,
        response: { 200: requestResponse },
      },
    },
    verificationController.reject,
  );
  app.post<Id & { Body: RevokeVerificationInput }>(
    "/doctors/:id/revoke-verification",
    {
      schema: {
        tags,
        params: idParams,
        body: revokeVerificationSchema,
        response: {
          200: success(z.object({ doctor: adminDoctorSchema })),
        },
      },
    },
    verificationController.revoke,
  );

  // ---- user management (Phase 9) ------------------------------------------
  const userResponse = success(z.object({ user: adminUserSchema }));

  app.get<{ Querystring: AdminUsersQueryInput }>(
    "/users",
    {
      schema: {
        tags,
        querystring: adminUsersQuerySchema,
        response: { 200: paginated(adminUserSchema) },
      },
    },
    adminController.listUsers,
  );
  app.get<Id>(
    "/users/:id",
    { schema: { tags, params: idParams, response: { 200: userResponse } } },
    adminController.getUser,
  );
  for (const [path, handler] of [
    ["deactivate", adminController.deactivateUser],
    ["activate", adminController.activateUser],
    ["unlock", adminController.unlockUser],
  ] as const) {
    app.post<Id & { Body: AdminUserActionInput }>(
      `/users/:id/${path}`,
      {
        schema: {
          tags,
          params: idParams,
          body: adminUserActionSchema,
          response: { 200: userResponse },
        },
      },
      handler,
    );
  }
  app.post<Id & { Body: AdminResetMfaInput }>(
    "/users/:id/reset-mfa",
    {
      schema: {
        tags,
        params: idParams,
        body: adminResetMfaSchema,
        response: { 200: userResponse },
      },
    },
    adminController.resetUserMfa,
  );
}
