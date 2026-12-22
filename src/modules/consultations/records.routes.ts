/** Under /consultations: shared files and the intake form (Phase 11). */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requestMeta } from "../../shared/http/request-meta.js";
import { dateTime, success } from "../../shared/http/response-schemas.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import { idParams, uuid } from "../../shared/validation/schemas.js";
import { downloadLinkSchema } from "../files/files.dto.js";
import {
  attachmentsService,
  type AttachmentWithFile,
} from "./attachments.service.js";
import {
  addAttachmentSchema,
  intakeAnswersSchema,
} from "./consultations.schemas.js";
import { intakeService } from "./intake.service.js";

export const attachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nullable(),
  uploadedById: z.string(),
  createdAt: dateTime,
});

export const intakeSchema = intakeAnswersSchema.extend({
  consultationId: z.string(),
  submittedAt: dateTime,
});

const toAttachmentDto = (a: AttachmentWithFile) => ({
  id: a.id,
  filename: a.file.filename,
  contentType: a.file.contentType,
  sizeBytes: a.file.sizeBytes,
  uploadedById: a.uploadedById,
  createdAt: a.createdAt,
});

const userOf = (request: FastifyRequest) => ({
  userId: request.user!.userId,
  role: request.user!.role,
});

export async function consultationRecordsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const tags = ["Consultations"];
  const preHandler = [authenticateToken];
  const attachmentResponse = success(
    z.object({ attachment: attachmentSchema }),
  );
  const intakeResponse = success(z.object({ intake: intakeSchema }));

  app.post(
    "/:id/attachments",
    {
      schema: {
        tags,
        params: idParams,
        body: addAttachmentSchema,
        response: { 200: attachmentResponse, 201: attachmentResponse },
      },
      preHandler,
    },
    async (request, reply) => {
      const { attachment, created } = await attachmentsService.attach(
        request.params.id,
        userOf(request),
        request.body.fileId,
        requestMeta(request),
      );
      return reply.status(created ? 201 : 200).send({
        success: true as const,
        data: { attachment: toAttachmentDto(attachment) },
        correlationId: request.correlationId,
      });
    },
  );

  app.get(
    "/:id/attachments",
    {
      schema: {
        tags,
        params: idParams,
        response: {
          200: success(z.object({ attachments: z.array(attachmentSchema) })),
        },
      },
      preHandler,
    },
    async (request, reply) => {
      const attachments = await attachmentsService.list(
        request.params.id,
        userOf(request),
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data: { attachments: attachments.map(toAttachmentDto) },
        correlationId: request.correlationId,
      });
    },
  );

  app.get(
    "/:id/attachments/:attachmentId/download",
    {
      schema: {
        tags,
        params: idParams.extend({ attachmentId: uuid("attachmentId") }),
        response: { 200: success(z.object({ download: downloadLinkSchema })) },
      },
      preHandler,
    },
    async (request, reply) => {
      const download = await attachmentsService.download(
        request.params.id,
        request.params.attachmentId,
        userOf(request),
        requestMeta(request),
      );
      // A signed link is a bearer credential: never cache it.
      reply.header("cache-control", "no-store");
      return reply.status(200).send({
        success: true as const,
        data: { download },
        correlationId: request.correlationId,
      });
    },
  );

  app.post(
    "/:id/intake",
    {
      schema: {
        tags,
        params: idParams,
        body: intakeAnswersSchema,
        response: { 201: intakeResponse },
      },
      preHandler,
    },
    async (request, reply) => {
      const intake = await intakeService.submit(
        request.params.id,
        userOf(request),
        request.body,
        requestMeta(request),
      );
      return reply.status(201).send({
        success: true as const,
        data: { intake },
        correlationId: request.correlationId,
      });
    },
  );

  app.get(
    "/:id/intake",
    {
      schema: { tags, params: idParams, response: { 200: intakeResponse } },
      preHandler,
    },
    async (request, reply) => {
      const intake = await intakeService.get(
        request.params.id,
        userOf(request),
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data: { intake },
        correlationId: request.correlationId,
      });
    },
  );
}
