/**
 * Direct-to-storage uploads (Phase 8).
 *
 * The API never streams file bytes. A client asks for an upload, gets a
 * presigned POST policy that only accepts the declared type and at most the
 * declared size, sends the file to object storage, then calls `complete`.
 * Completion checks the stored bytes (size, and type by content, not by
 * name) before the file becomes READY; a file that fails is deleted.
 *
 * Unfinished uploads expire: `cleanupExpiredUploads` (a worker job) deletes
 * their objects. A PENDING row is only ever completed before `expiresAt`, and
 * cleanup only touches rows that expired more than `CLEANUP_GRACE_MS` ago,
 * so the two can never act on the same file.
 */
import { randomUUID } from "node:crypto";
import {
  AuditOutcome,
  FileStatus,
  UserRole,
  type FileUpload,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import {
  FileRejectedError,
  FileStateError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UploadIncompleteError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import { auditService } from "../../shared/security/audit.service.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import {
  getObjectStorage,
  type ObjectStorage,
  type PresignedUpload,
} from "../../infrastructure/storage/object-storage.js";
import {
  FILE_PURPOSES,
  MAX_PENDING_UPLOADS_PER_USER,
  type FilePurposeName,
} from "./files.purposes.js";
import { SNIFF_BYTES, sniffContentType } from "./magic-bytes.js";
import type { CreateUploadInput } from "./files.schemas.js";

export interface Actor {
  userId: string;
  role: UserRole;
}

export interface FilesSettings {
  uploadUrlTtlSec: number;
  downloadUrlTtlSec: number;
  pendingTtlMin: number;
}

/** How long after `expiresAt` cleanup waits before touching an upload. */
export const CLEANUP_GRACE_MS = 60_000;

const RESOURCE = "FileUpload";

export class FilesService {
  constructor(
    private readonly storageFactory: () => ObjectStorage = getObjectStorage,
    private readonly clock: Clock = systemClock,
    private readonly settings: FilesSettings = {
      uploadUrlTtlSec: env.FILE_UPLOAD_URL_TTL_SEC,
      downloadUrlTtlSec: env.FILE_DOWNLOAD_URL_TTL_SEC,
      pendingTtlMin: env.FILE_PENDING_TTL_MIN,
    },
  ) {}

  private get storage(): ObjectStorage {
    return this.storageFactory();
  }

  async createUpload(
    actor: Actor,
    input: CreateUploadInput,
    meta: RequestMeta,
  ): Promise<{ file: FileUpload; upload: PresignedUpload }> {
    const purpose = FILE_PURPOSES[input.purpose as FilePurposeName];
    if (!(purpose.roles as readonly UserRole[]).includes(actor.role)) {
      throw new ForbiddenError(
        `Your account cannot upload files for ${input.purpose}`,
      );
    }
    if (
      !(purpose.contentTypes as readonly string[]).includes(input.contentType)
    ) {
      throw new ValidationError(
        `${input.purpose} accepts ${purpose.contentTypes.join(", ")}`,
        { field: "contentType" },
      );
    }
    if (input.sizeBytes > purpose.maxBytes) {
      throw new ValidationError(
        `${input.purpose} files may be at most ${purpose.maxBytes} bytes`,
        { field: "sizeBytes", maxBytes: purpose.maxBytes },
      );
    }

    const now = this.clock.now();
    const id = randomUUID();
    const objectKey = `${input.purpose}/${id}`;
    const pendingTtlSec = this.settings.pendingTtlMin * 60;
    const expiresAt = new Date(now.getTime() + pendingTtlSec * 1000);

    const file = await prisma.$transaction(async (tx) => {
      // One user's upload requests queue here, so the cap cannot be raced.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`files:${actor.userId}`}))`;
      const pending = await tx.fileUpload.count({
        where: {
          ownerId: actor.userId,
          status: FileStatus.PENDING,
          expiresAt: { gt: now },
        },
      });
      if (pending >= MAX_PENDING_UPLOADS_PER_USER) {
        throw new TooManyRequestsError(
          `You have ${pending} unfinished uploads. Complete them or wait for them to expire.`,
        );
      }
      return tx.fileUpload.create({
        data: {
          id,
          ownerId: actor.userId,
          purpose: input.purpose,
          objectKey,
          filename: input.filename,
          contentType: input.contentType,
          maxBytes: input.sizeBytes,
          expiresAt,
        },
      });
    });

    let upload: PresignedUpload;
    try {
      upload = await this.storage.presignUpload({
        key: objectKey,
        contentType: input.contentType,
        maxBytes: input.sizeBytes,
        // The form must not outlive the upload it belongs to.
        expiresInSec: Math.min(this.settings.uploadUrlTtlSec, pendingTtlSec),
      });
    } catch (err) {
      // The row stays PENDING with no object; cleanup expires it.
      throw this.storageUnavailable(err, "presign upload", file.id);
    }

    await auditService.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: "FILE_UPLOAD_STARTED",
      resourceType: RESOURCE,
      resourceId: file.id,
      ...meta,
      metadata: {
        purpose: input.purpose,
        contentType: input.contentType,
        declaredBytes: input.sizeBytes,
      },
    });

    return { file, upload };
  }

  async completeUpload(
    actor: Actor,
    id: string,
    meta: RequestMeta,
  ): Promise<FileUpload> {
    const file = await prisma.fileUpload.findUnique({ where: { id } });
    // Only the uploader finishes an upload; anyone else learns nothing.
    if (!file || file.ownerId !== actor.userId) {
      throw new NotFoundError("File", id);
    }
    if (file.status === FileStatus.READY) return file;
    this.assertPending(file);

    let stored;
    try {
      stored = await this.storage.head(file.objectKey);
    } catch (err) {
      throw this.storageUnavailable(err, "head", file.id);
    }
    if (!stored) throw new UploadIncompleteError();

    let reason: string | null = null;
    if (stored.size <= 0 || stored.size > file.maxBytes) {
      reason = `The file is ${stored.size} bytes; ${file.maxBytes} were declared`;
    } else {
      let prefix: Buffer;
      try {
        prefix = await this.storage.readPrefix(file.objectKey, SNIFF_BYTES);
      } catch (err) {
        throw this.storageUnavailable(err, "read", file.id);
      }
      const sniffed = sniffContentType(prefix);
      if (sniffed !== file.contentType) {
        reason = sniffed
          ? `The file content is ${sniffed}, not ${file.contentType}`
          : `The file content is not ${file.contentType}`;
      }
    }

    if (reason) return this.reject(actor, file, reason, meta);

    const now = this.clock.now();
    const { count } = await prisma.fileUpload.updateMany({
      where: { id, status: FileStatus.PENDING, expiresAt: { gt: now } },
      data: {
        status: FileStatus.READY,
        sizeBytes: stored.size,
        completedAt: now,
      },
    });
    const current = await prisma.fileUpload.findUniqueOrThrow({
      where: { id },
    });
    if (count === 0) {
      // A concurrent completion won the race, or the window just closed.
      if (current.status === FileStatus.READY) return current;
      this.assertPending(current);
      throw new FileStateError("This upload can no longer be completed");
    }

    await auditService.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: "FILE_UPLOAD_COMPLETED",
      resourceType: RESOURCE,
      resourceId: id,
      ...meta,
      metadata: {
        purpose: file.purpose,
        contentType: file.contentType,
        sizeBytes: stored.size,
      },
    });
    return current;
  }

  /** Metadata: the owner, or an admin. Everyone else gets a 404. */
  async getFile(actor: Actor, id: string): Promise<FileUpload> {
    const file = await prisma.fileUpload.findUnique({ where: { id } });
    if (!file || !this.canRead(actor, file)) {
      throw new NotFoundError("File", id);
    }
    return file;
  }

  async issueDownloadUrl(
    actor: Actor,
    id: string,
    meta: RequestMeta,
  ): Promise<{ url: string; expiresAt: Date }> {
    return this.signDownload(actor, await this.getFile(actor, id), meta);
  }

  /**
   * Signs a link to a file the caller may read. Another module that shares
   * files (consultation attachments) makes that check itself first.
   */
  async signDownload(
    actor: Actor,
    file: FileUpload,
    meta: RequestMeta,
    context: Record<string, string> = {},
  ): Promise<{ url: string; expiresAt: Date }> {
    if (file.status !== FileStatus.READY) {
      throw new FileStateError(
        `This file is ${file.status.toLowerCase()} and cannot be downloaded`,
      );
    }

    let link;
    try {
      link = await this.storage.presignDownload({
        key: file.objectKey,
        expiresInSec: this.settings.downloadUrlTtlSec,
        filename: file.filename,
        contentType: file.contentType,
      });
    } catch (err) {
      throw this.storageUnavailable(err, "presign download", file.id);
    }

    await auditService.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: "FILE_DOWNLOAD_URL_ISSUED",
      resourceType: RESOURCE,
      resourceId: file.id,
      ...meta,
      metadata: {
        purpose: file.purpose,
        ownAccess: file.ownerId === actor.userId,
        ...context,
      },
    });
    return link;
  }

  /**
   * Deletes the objects of uploads that were never completed and marks them
   * EXPIRED. A row whose object could not be deleted stays PENDING and is
   * tried again on the next run.
   */
  async cleanupExpiredUploads(batchSize = 100): Promise<{
    expired: number;
    failed: number;
  }> {
    const cutoff = new Date(this.clock.now().getTime() - CLEANUP_GRACE_MS);
    const stale = await prisma.fileUpload.findMany({
      where: { status: FileStatus.PENDING, expiresAt: { lt: cutoff } },
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
      take: batchSize,
      select: { id: true, objectKey: true },
    });

    let expired = 0;
    let failed = 0;
    for (const row of stale) {
      try {
        await this.storage.delete(row.objectKey);
      } catch (err) {
        failed += 1;
        logger.warn(
          { err, fileId: row.id },
          "Could not delete an expired upload; will retry",
        );
        continue;
      }
      const { count } = await prisma.fileUpload.updateMany({
        where: { id: row.id, status: FileStatus.PENDING },
        data: { status: FileStatus.EXPIRED },
      });
      expired += count;
    }

    if (expired > 0 || failed > 0) {
      logger.info({ expired, failed }, "Expired uploads cleaned up");
    }
    return { expired, failed };
  }

  private canRead(actor: Actor, file: FileUpload): boolean {
    return file.ownerId === actor.userId || actor.role === UserRole.ADMIN;
  }

  private assertPending(file: FileUpload): void {
    if (file.status !== FileStatus.PENDING) {
      throw new FileStateError(
        `This upload is ${file.status.toLowerCase()} and cannot be completed`,
      );
    }
    if (file.expiresAt.getTime() <= this.clock.now().getTime()) {
      throw new FileStateError(
        "The upload window has closed. Start a new upload.",
      );
    }
  }

  private async reject(
    actor: Actor,
    file: FileUpload,
    reason: string,
    meta: RequestMeta,
  ): Promise<never> {
    const { count } = await prisma.fileUpload.updateMany({
      where: { id: file.id, status: FileStatus.PENDING },
      data: { status: FileStatus.REJECTED, rejectionReason: reason },
    });
    if (count === 0) {
      const current = await prisma.fileUpload.findUniqueOrThrow({
        where: { id: file.id },
      });
      this.assertPending(current);
    }

    try {
      await this.storage.delete(file.objectKey);
    } catch (err) {
      // The row is REJECTED and can never be served; only the bytes linger.
      logger.warn(
        { err, fileId: file.id },
        "Could not delete a rejected upload",
      );
    }

    await auditService.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: "FILE_UPLOAD_REJECTED",
      resourceType: RESOURCE,
      resourceId: file.id,
      outcome: AuditOutcome.FAILURE,
      ...meta,
      metadata: { purpose: file.purpose, reason },
    });
    throw new FileRejectedError(reason);
  }

  private storageUnavailable(err: unknown, op: string, fileId: string) {
    logger.error({ err, op, fileId }, "Object storage request failed");
    return new ServiceUnavailableError(
      "File storage is temporarily unavailable. Please try again.",
    );
  }
}

export const filesService = new FilesService();
