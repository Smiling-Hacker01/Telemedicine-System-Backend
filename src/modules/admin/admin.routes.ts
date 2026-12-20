import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { adminController } from "./admin.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { auditQuerySchema } from "./admin.schemas.js";

const tags = ["Admin"];

export async function adminRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Enforce ADMIN role on all /admin endpoints
  app.addHook("preHandler", authenticateToken);
  app.addHook("preHandler", requireRoles([UserRole.ADMIN]));

  app.get("/analytics", { schema: { tags } }, adminController.getDashboard);
  app.get(
    "/audit-logs",
    { schema: { tags, querystring: auditQuerySchema } },
    adminController.getAuditLogs,
  );
}
