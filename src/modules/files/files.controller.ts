import type { FastifyReply, FastifyRequest } from "fastify";
import { requestMeta } from "../../shared/http/request-meta.js";
import { filesService, FilesService, type Actor } from "./files.service.js";
import { toFileDto } from "./files.dto.js";
import type { CreateUploadInput } from "./files.schemas.js";

const actorOf = (request: FastifyRequest): Actor => ({
  userId: request.user!.userId,
  role: request.user!.role,
});

type IdRequest = FastifyRequest<{ Params: { id: string } }>;

export class FilesController {
  constructor(private readonly service: FilesService = filesService) {}

  createUpload = async (
    request: FastifyRequest<{ Body: CreateUploadInput }>,
    reply: FastifyReply,
  ) => {
    const { file, upload } = await this.service.createUpload(
      actorOf(request),
      request.body,
      requestMeta(request),
    );
    return reply.status(201).send({
      success: true,
      message: "Upload the file to the given URL, then complete the upload",
      data: {
        file: toFileDto(file),
        upload: {
          method: "POST" as const,
          url: upload.url,
          fields: upload.fields,
          fileField: "file" as const,
          maxBytes: file.maxBytes,
          expiresAt: upload.expiresAt,
        },
      },
      correlationId: request.correlationId,
    });
  };

  completeUpload = async (request: IdRequest, reply: FastifyReply) => {
    const file = await this.service.completeUpload(
      actorOf(request),
      request.params.id,
      requestMeta(request),
    );
    return reply.status(200).send({
      success: true,
      data: { file: toFileDto(file) },
      correlationId: request.correlationId,
    });
  };

  getFile = async (request: IdRequest, reply: FastifyReply) => {
    const file = await this.service.getFile(
      actorOf(request),
      request.params.id,
    );
    return reply.status(200).send({
      success: true,
      data: { file: toFileDto(file) },
      correlationId: request.correlationId,
    });
  };

  getDownloadUrl = async (request: IdRequest, reply: FastifyReply) => {
    const download = await this.service.issueDownloadUrl(
      actorOf(request),
      request.params.id,
      requestMeta(request),
    );
    // A signed link is a bearer credential: never cache it.
    reply.header("cache-control", "no-store");
    return reply.status(200).send({
      success: true,
      data: { download },
      correlationId: request.correlationId,
    });
  };
}

export const filesController = new FilesController();
