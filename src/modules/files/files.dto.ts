/**
 * What a client sees of an uploaded file. The storage key is internal: files
 * are only ever reached through the API, which checks access first.
 */
import { z } from "zod";
import type { FileUpload } from "@prisma/client";
import { dateTime } from "../../shared/http/response-schemas.js";

export const fileSchema = z.object({
  id: z.string(),
  purpose: z.string(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nullable(),
  status: z.enum(["PENDING", "READY", "REJECTED", "EXPIRED"]),
  rejectionReason: z.string().nullable(),
  expiresAt: dateTime,
  completedAt: dateTime.nullable(),
  createdAt: dateTime,
});

export const presignedUploadSchema = z.object({
  method: z.literal("POST"),
  url: z.string(),
  fields: z.record(z.string(), z.string()),
  /** The form field the file must be sent in, after every entry of `fields`. */
  fileField: z.literal("file"),
  maxBytes: z.number().int(),
  expiresAt: dateTime,
});

export const downloadLinkSchema = z.object({
  url: z.string(),
  expiresAt: dateTime,
});

export type FileDto = z.output<typeof fileSchema>;

export function toFileDto(file: FileUpload): FileDto {
  return {
    id: file.id,
    purpose: file.purpose,
    filename: file.filename,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    status: file.status,
    rejectionReason: file.rejectionReason,
    expiresAt: file.expiresAt,
    completedAt: file.completedAt,
    createdAt: file.createdAt,
  };
}
