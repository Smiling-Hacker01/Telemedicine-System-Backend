import { FastifyRequest, FastifyReply } from "fastify";
import { adminService, AdminService } from "./admin.service.js";
import { adminUsersService, AdminUsersService } from "./admin-users.service.js";
import { toAdminUser } from "./admin.dto.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import type {
  AdminResetMfaInput,
  AdminUserActionInput,
  AdminUsersQueryInput,
  AdminBookingsQueryInput,
  AdminDoctorsQueryInput,
  AuditQueryInput,
} from "./admin.schemas.js";
import { toConsultationDto } from "../consultations/consultations.dto.js";
import { toAdminDoctor } from "../doctors/doctors.dto.js";

export class AdminController {
  constructor(
    private service: AdminService = adminService,
    private users: AdminUsersService = adminUsersService,
  ) {}

  listUsers = async (
    request: FastifyRequest<{ Querystring: AdminUsersQueryInput }>,
    reply: FastifyReply,
  ) => {
    const q = request.query;
    const { total, users } = await this.users.list(q);
    return reply.status(200).send({
      success: true,
      data: users.map((u) => toAdminUser(u)),
      meta: {
        page: q.page,
        limit: q.limit,
        total,
        totalPages: Math.ceil(total / q.limit),
      },
      correlationId: request.correlationId,
    });
  };

  getUser = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const user = await this.users.get(request.params.id);
    return reply.status(200).send({
      success: true,
      data: { user: toAdminUser(user) },
      correlationId: request.correlationId,
    });
  };

  /** One handler per account action; each answers with the updated account. */
  private userAction =
    <B>(
      action: (
        adminId: string,
        targetId: string,
        body: B,
        meta: ReturnType<typeof requestMeta>,
      ) => Promise<Parameters<typeof toAdminUser>[0]>,
      message: string,
    ) =>
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: B }>,
      reply: FastifyReply,
    ) => {
      const user = await action(
        request.user!.userId,
        request.params.id,
        request.body as B,
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true,
        message,
        data: { user: toAdminUser(user) },
        correlationId: request.correlationId,
      });
    };

  deactivateUser = this.userAction<AdminUserActionInput>(
    (...a) => this.users.deactivate(...a),
    "Account deactivated and signed out everywhere",
  );
  activateUser = this.userAction<AdminUserActionInput>(
    (...a) => this.users.activate(...a),
    "Account activated",
  );
  unlockUser = this.userAction<AdminUserActionInput>(
    (...a) => this.users.unlock(...a),
    "Account unlocked",
  );
  resetUserMfa = this.userAction<AdminResetMfaInput>(
    (...a) => this.users.resetMfa(...a),
    "MFA turned off; the user was signed out everywhere",
  );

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
