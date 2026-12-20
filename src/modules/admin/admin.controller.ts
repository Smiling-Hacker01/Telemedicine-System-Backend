import { FastifyRequest, FastifyReply } from "fastify";
import { adminService, AdminService } from "./admin.service.js";
import type { AuditQueryInput } from "./admin.schemas.js";

export class AdminController {
  constructor(private service: AdminService = adminService) {}

  getDashboard = async (request: FastifyRequest, reply: FastifyReply) => {
    const dashboard = await this.service.getDashboardAnalytics();

    return reply.status(200).send({
      success: true,
      data: dashboard,
      correlationId: request.correlationId,
    });
  };

  getAuditLogs = async (
    request: FastifyRequest<{ Querystring: AuditQueryInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.getAuditLogs(request.query);

    return reply.status(200).send({
      success: true,
      data: result.logs,
      meta: result.meta,
      correlationId: request.correlationId,
    });
  };
}

export const adminController = new AdminController();
