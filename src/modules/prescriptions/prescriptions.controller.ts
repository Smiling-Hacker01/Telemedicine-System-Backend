import { FastifyRequest, FastifyReply } from "fastify";
import {
  prescriptionsService,
  PrescriptionsService,
} from "./prescriptions.service.js";
import type {
  AmendPrescriptionInput,
  CreatePrescriptionInput,
} from "./prescriptions.schemas.js";
import { verificationPage } from "./verification-page.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { contentDisposition } from "../../infrastructure/storage/object-storage.js";

const userOf = (request: FastifyRequest) => ({
  userId: request.user!.userId,
  role: request.user!.role,
});

export class PrescriptionsController {
  constructor(private service: PrescriptionsService = prescriptionsService) {}

  createPrescription = async (
    request: FastifyRequest<{ Body: CreatePrescriptionInput }>,
    reply: FastifyReply,
  ) => {
    const userId = request.user!.userId;
    const prescription = await this.service.createPrescription(
      userId,
      request.body,
      requestMeta(request),
    );

    return reply.status(201).send({
      success: true,
      message: "Medical prescription created and digitally signed successfully",
      data: { prescription },
      correlationId: request.correlationId,
    });
  };

  amend = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: AmendPrescriptionInput;
    }>,
    reply: FastifyReply,
  ) => {
    const prescription = await this.service.amend(
      request.user!.userId,
      request.params.id,
      request.body,
      requestMeta(request),
    );
    return reply.status(201).send({
      success: true,
      message: "The prescription was amended; earlier versions are kept",
      data: { prescription },
      correlationId: request.correlationId,
    });
  };

  getPrescription = async (
    request: FastifyRequest<{ Params: { consultationId: string } }>,
    reply: FastifyReply,
  ) => {
    const data = await this.service.getPrescriptionByConsultationId(
      request.params.consultationId,
      userOf(request),
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      data,
      correlationId: request.correlationId,
    });
  };

  listMine = async (
    request: FastifyRequest<{ Querystring: { page: number; limit: number } }>,
    reply: FastifyReply,
  ) => {
    const { page, limit } = request.query;
    const { items, total } = await this.service.listForPatient(
      userOf(request),
      request.query,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      data: items,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
      correlationId: request.correlationId,
    });
  };

  getPdf = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const { filename, pdf } = await this.service.renderPdf(
      request.params.id,
      userOf(request),
      requestMeta(request),
    );
    return reply
      .status(200)
      .header("content-type", "application/pdf")
      .header("content-disposition", contentDisposition(filename))
      .header("cache-control", "private, no-store")
      .send(pdf);
  };

  /** A person scanning the QR code gets a page; programs get JSON. */
  verify = async (
    request: FastifyRequest<{
      Params: { id: string; signatureDigest: string };
    }>,
    reply: FastifyReply,
  ) => {
    const { id, signatureDigest } = request.params;
    const verification = await this.service.verify(id, signatureDigest);
    reply
      .status(200)
      .header("cache-control", "no-store")
      .header("vary", "accept");
    if (/\btext\/html\b/i.test(request.headers.accept ?? "")) {
      return reply
        .header("content-type", "text/html; charset=utf-8")
        .send(verificationPage(verification));
    }
    return reply.send({
      success: true,
      data: { verification },
      correlationId: request.correlationId,
    });
  };
}

export const prescriptionsController = new PrescriptionsController();
