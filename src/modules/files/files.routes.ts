import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import { success } from "../../shared/http/response-schemas.js";
import { filesController } from "./files.controller.js";
import {
  downloadLinkSchema,
  fileSchema,
  presignedUploadSchema,
} from "./files.dto.js";
import { createUploadSchema, type CreateUploadInput } from "./files.schemas.js";

const tags = ["Files"];
const uploaders = [
  authenticateToken,
  requireRoles([UserRole.PATIENT, UserRole.DOCTOR]),
];
const readers = [
  authenticateToken,
  requireRoles([UserRole.PATIENT, UserRole.DOCTOR, UserRole.ADMIN]),
];

const fileResponse = success(z.object({ file: fileSchema }));

export async function filesRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post<{ Body: CreateUploadInput }>(
    "/uploads",
    {
      schema: {
        tags,
        body: createUploadSchema,
        response: {
          201: success(
            z.object({ file: fileSchema, upload: presignedUploadSchema }),
          ),
        },
      },
      preHandler: uploaders,
    },
    filesController.createUpload,
  );

  // Takes no body: the stored object is the input.
  app.post<{ Params: { id: string } }>(
    "/:id/complete",
    {
      schema: { tags, params: idParams, response: { 200: fileResponse } },
      preHandler: uploaders,
    },
    filesController.completeUpload,
  );

  app.get<{ Params: { id: string } }>(
    "/:id",
    {
      schema: { tags, params: idParams, response: { 200: fileResponse } },
      preHandler: readers,
    },
    filesController.getFile,
  );

  app.get<{ Params: { id: string } }>(
    "/:id/download",
    {
      schema: {
        tags,
        params: idParams,
        response: { 200: success(z.object({ download: downloadLinkSchema })) },
      },
      preHandler: readers,
    },
    filesController.getDownloadUrl,
  );
}
