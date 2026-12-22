/**
 * Files shared in a consultation (Phase 11): lab reports, images. The file is
 * uploaded first (purpose `consultation-attachment`, Phase 8), then attached.
 * Only the two parties can list or download attachments; every read is
 * audited.
 */
import { FileStatus, type Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import {
  isUniqueViolation,
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  ConflictError,
  ConsultationNotOpenError,
  FileStateError,
  NotFoundError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { filesService, FilesService } from "../files/files.service.js";
import type { FilePurposeName } from "../files/files.purposes.js";
import { publishConsultationEvent } from "./consultation-events.js";
import { canShareFiles } from "./open-window.js";
import {
  auditParty,
  requireParty,
  type RequestingUser,
} from "./party-access.js";

export const MAX_ATTACHMENTS = 20;
const PURPOSE: FilePurposeName = "consultation-attachment";

const withFile = {
  file: { select: { filename: true, contentType: true, sizeBytes: true } },
} satisfies Prisma.ConsultationAttachmentInclude;
export type AttachmentWithFile = Prisma.ConsultationAttachmentGetPayload<{
  include: typeof withFile;
}>;

export class AttachmentsService {
  constructor(private readonly files: FilesService = filesService) {}

  /** Attaching the same file again returns the attachment (`created: false`). */
  async attach(
    consultationId: string,
    user: RequestingUser,
    fileId: string,
    meta: RequestMeta = {},
  ): Promise<{ attachment: AttachmentWithFile; created: boolean }> {
    const action = "CONSULTATION_ATTACHMENT_ADDED";
    const c = await requireParty(consultationId, user, action, meta);

    const file = await prisma.fileUpload.findUnique({ where: { id: fileId } });
    // Someone else's file is simply not found.
    if (!file || file.ownerId !== user.userId) {
      throw new NotFoundError("File", fileId);
    }
    if (file.purpose !== PURPOSE) {
      throw new ValidationError(
        `Upload the file with purpose ${PURPOSE} to share it here`,
        { field: "fileId" },
      );
    }
    if (file.status !== FileStatus.READY) {
      throw new FileStateError(
        `This file is ${file.status.toLowerCase()} and cannot be shared`,
      );
    }

    const result = await withTransactionRetry(() =>
      prisma
        .$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM consultations WHERE id = ${consultationId}::uuid FOR UPDATE`;
          const existing = await tx.consultationAttachment.findUnique({
            where: { fileId },
            include: withFile,
          });
          if (existing) {
            if (existing.consultationId !== consultationId) {
              throw new ConflictError(
                "This file is already shared in another consultation",
              );
            }
            return { attachment: existing, created: false };
          }

          const { status } = await tx.consultation.findUniqueOrThrow({
            where: { id: consultationId },
            select: { status: true },
          });
          const open = canShareFiles(status);
          if (!open.ok) {
            throw new ConsultationNotOpenError(open.reason, open.message);
          }
          const count = await tx.consultationAttachment.count({
            where: { consultationId },
          });
          if (count >= MAX_ATTACHMENTS) {
            throw new ConflictError(
              `A consultation can have at most ${MAX_ATTACHMENTS} attachments`,
            );
          }
          return {
            attachment: await tx.consultationAttachment.create({
              data: { consultationId, fileId, uploadedById: user.userId },
              include: withFile,
            }),
            created: true,
          };
        }, TX_LIMITS)
        .catch((err: unknown) => {
          // Attached to another consultation at the same moment.
          if (isUniqueViolation(err, "fileId")) {
            throw new ConflictError(
              "This file is already shared in another consultation",
            );
          }
          throw err;
        }),
    );

    if (result.created) {
      const { attachment } = result;
      await auditParty(action, consultationId, user, meta, {
        metadata: { party: c.party, attachmentId: attachment.id, fileId },
      });
      await publishConsultationEvent(consultationId, {
        type: "attachment",
        attachmentId: attachment.id,
        uploadedById: user.userId,
      });
    }
    return result;
  }

  /** Oldest first; at most MAX_ATTACHMENTS, so there are no pages. */
  async list(
    consultationId: string,
    user: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<AttachmentWithFile[]> {
    const action = "CONSULTATION_ATTACHMENTS_VIEWED";
    const c = await requireParty(consultationId, user, action, meta);
    const attachments = await prisma.consultationAttachment.findMany({
      where: { consultationId },
      include: withFile,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    await auditParty(action, consultationId, user, meta, {
      metadata: { party: c.party, count: attachments.length },
    });
    return attachments;
  }

  /** A short-lived link for either party (audited by the files service). */
  async download(
    consultationId: string,
    attachmentId: string,
    user: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<{ url: string; expiresAt: Date }> {
    await requireParty(
      consultationId,
      user,
      "CONSULTATION_ATTACHMENT_DOWNLOADED",
      meta,
    );
    const attachment = await prisma.consultationAttachment.findFirst({
      where: { id: attachmentId, consultationId },
      include: { file: true },
    });
    if (!attachment) throw new NotFoundError("Attachment", attachmentId);
    return this.files.signDownload(user, attachment.file, meta, {
      consultationId,
      attachmentId,
    });
  }
}

export const attachmentsService = new AttachmentsService();
