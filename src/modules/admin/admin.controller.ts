import { FastifyRequest, FastifyReply } from "fastify";
import { adminService, AdminService } from "./admin.service.js";
import type {
  AdminBookingsQueryInput,
  AdminDoctorsQueryInput,
  AuditQueryInput,
} from "./admin.schemas.js";
import { toConsultationDto } from "../consultations/consultations.dto.js";
import { toAdminDoctor } from "../doctors/doctors.dto.js";

export class AdminController {
  constructor(private service: AdminService = adminService) {}

  getDashboard = async (request: FastifyRequest, reply: FastifyReply) => {
    const dashboard = await this.service.getDashboardAnalytics();

    return reply.status(200).send({
      success: true,
      data: {
        ...dashboard,
        recentBookings: dashboard.recentBookings.map((c) =>
          toConsultationDto(c, { includeNotes: false }),
        ),
      },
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

  listDoctors = async (
    request: FastifyRequest<{ Querystring: AdminDoctorsQueryInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.listDoctors(request.query);
    return reply.status(200).send({
      success: true,
      data: result.doctors.map(toAdminDoctor),
      meta: result.meta,
      correlationId: request.correlationId,
    });
  };

  listBookings = async (
    request: FastifyRequest<{ Querystring: AdminBookingsQueryInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.listBookings(request.query);
    return reply.status(200).send({
      success: true,
      data: result.bookings.map((c) =>
        toConsultationDto(c, { includeNotes: false }),
      ),
      meta: result.meta,
      correlationId: request.correlationId,
    });
  };
}

export const adminController = new AdminController();
