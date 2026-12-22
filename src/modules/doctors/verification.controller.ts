import type { FastifyReply, FastifyRequest } from "fastify";
import {
  verificationService,
  VerificationService,
} from "./verification.service.js";
import {
  toAdminVerificationRequest,
  toVerificationRequest,
} from "./verification.dto.js";
import { toAdminDoctor } from "./doctors.dto.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import type {
  AdminVerificationQueryInput,
  ApproveVerificationInput,
  CreateVerificationRequestInput,
  RejectVerificationInput,
  RevokeVerificationInput,
  UpdateVerificationRequestInput,
} from "./verification.schemas.js";

type IdRequest<B> = FastifyRequest<{ Params: { id: string }; Body: B }>;
type IdOnly = FastifyRequest<{ Params: { id: string } }>;

export class VerificationController {
  constructor(private service: VerificationService = verificationService) {}

  // ---- the doctor ---------------------------------------------------------

  create = async (
    request: FastifyRequest<{ Body: CreateVerificationRequestInput }>,
    reply: FastifyReply,
  ) => {
    const created = await this.service.create(
      request.user!.userId,
      request.body,
      requestMeta(request),
    );
    return reply.status(201).send({
      success: true,
      message: "Verification request started",
      data: { request: toVerificationRequest(created) },
      correlationId: request.correlationId,
    });
  };

  listOwn = async (request: FastifyRequest, reply: FastifyReply) => {
    const requests = await this.service.listOwn(request.user!.userId);
    return reply.status(200).send({
      success: true,
      data: { requests: requests.map(toVerificationRequest) },
      correlationId: request.correlationId,
    });
  };

  getOwn = async (request: IdOnly, reply: FastifyReply) => {
    const found = await this.service.getOwn(
      request.user!.userId,
      request.params.id,
    );
    return reply.status(200).send({
      success: true,
      data: { request: toVerificationRequest(found) },
      correlationId: request.correlationId,
    });
  };

  update = async (
    request: IdRequest<UpdateVerificationRequestInput>,
    reply: FastifyReply,
  ) => {
    const updated = await this.service.update(
      request.user!.userId,
      request.params.id,
      request.body,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Verification request updated",
      data: { request: toVerificationRequest(updated) },
      correlationId: request.correlationId,
    });
  };

  submit = async (request: IdOnly, reply: FastifyReply) => {
    const submitted = await this.service.submit(
      request.user!.userId,
      request.params.id,
      request.user!.emailVerified,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Submitted for review. We will email you when it is reviewed.",
      data: { request: toVerificationRequest(submitted) },
      correlationId: request.correlationId,
    });
  };

  // ---- administrators -----------------------------------------------------

  listForAdmin = async (
    request: FastifyRequest<{ Querystring: AdminVerificationQueryInput }>,
    reply: FastifyReply,
  ) => {
    const q = request.query;
    const { total, requests } = await this.service.listForAdmin(q);
    return reply.status(200).send({
      success: true,
      data: requests.map(toAdminVerificationRequest),
      meta: {
        page: q.page,
        limit: q.limit,
        total,
        totalPages: Math.ceil(total / q.limit),
      },
      correlationId: request.correlationId,
    });
  };

  getForAdmin = async (request: IdOnly, reply: FastifyReply) => {
    const found = await this.service.getForAdmin(request.params.id);
    return reply.status(200).send({
      success: true,
      data: { request: toAdminVerificationRequest(found) },
      correlationId: request.correlationId,
    });
  };

  approve = async (
    request: IdRequest<ApproveVerificationInput>,
    reply: FastifyReply,
  ) => {
    const approved = await this.service.approve(
      request.user!.userId,
      request.params.id,
      request.body,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Approved. The doctor now holds the verified badge.",
      data: { request: toAdminVerificationRequest(approved) },
      correlationId: request.correlationId,
    });
  };

  reject = async (
    request: IdRequest<RejectVerificationInput>,
    reply: FastifyReply,
  ) => {
    const rejected = await this.service.reject(
      request.user!.userId,
      request.params.id,
      request.body,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Rejected. The doctor was told why and may submit again.",
      data: { request: toAdminVerificationRequest(rejected) },
      correlationId: request.correlationId,
    });
  };

  revoke = async (
    request: IdRequest<RevokeVerificationInput>,
    reply: FastifyReply,
  ) => {
    const doctor = await this.service.revoke(
      request.user!.userId,
      request.params.id,
      request.body,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Verified badge removed",
      data: { doctor: toAdminDoctor(doctor) },
      correlationId: request.correlationId,
    });
  };
}

export const verificationController = new VerificationController();
