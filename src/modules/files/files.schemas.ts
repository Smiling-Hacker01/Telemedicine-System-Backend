import { z } from "zod";
import {
  FILE_PURPOSE_NAMES,
  UPLOADABLE_CONTENT_TYPES,
} from "./files.purposes.js";

/**
 * A display name for the file. Path parts and control characters are not
 * allowed; the stored object key never uses it.
 */
export const uploadFilename = z
  .string()
  .trim()
  .min(1, "filename is required")
  .max(200, "filename must be at most 200 characters")
  .refine(
    (v) =>
      ![...v].some(
        (c) =>
          c.charCodeAt(0) < 0x20 || c === "\u007f" || c === "/" || c === "\\",
      ),
    {
      message: "filename must not contain slashes or control characters",
    },
  )
  .refine((v) => v !== "." && v !== "..", {
    message: "filename is not valid",
  });

export const createUploadSchema = z
  .object({
    purpose: z.enum(FILE_PURPOSE_NAMES),
    filename: uploadFilename,
    contentType: z.enum(UPLOADABLE_CONTENT_TYPES),
    sizeBytes: z.number().int().positive(),
  })
  .strict();

export type CreateUploadInput = z.infer<typeof createUploadSchema>;
