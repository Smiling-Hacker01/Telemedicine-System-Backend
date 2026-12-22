import { z } from "zod";
import { pagination, uuid } from "../../shared/validation/schemas.js";

/** C0 controls and DEL, except tab, line feed and carriage return. */
function isControl(ch: string): boolean {
  const c = ch.codePointAt(0)!;
  return (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f;
}

/** Printable text: control characters (other than line breaks) are refused. */
const comment = z
  .string()
  .trim()
  .min(1, "comment must not be empty")
  .max(2000)
  .refine(
    (s) => ![...s].some(isControl),
    "comment must not contain control characters",
  );
const rating = z.number().int().min(1).max(5);

export const createReviewSchema = z
  .object({ rating, comment: comment.optional() })
  .strict();

/** A null comment removes it. */
export const updateReviewSchema = z
  .object({ rating: rating.optional(), comment: comment.nullable().optional() })
  .strict()
  .refine((v) => v.rating !== undefined || v.comment !== undefined, {
    message: "Give a rating or a comment to change",
  });

export const hideReviewSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .strict();

export const reviewsQuerySchema = z.object(pagination(50, 10));

export const adminReviewsQuerySchema = z.object({
  ...pagination(100, 20),
  hidden: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  doctorId: uuid("doctorId").optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
});

export type CreateReviewInput = z.infer<typeof createReviewSchema>;
export type UpdateReviewInput = z.infer<typeof updateReviewSchema>;
export type HideReviewInput = z.infer<typeof hideReviewSchema>;
export type AdminReviewsQuery = z.infer<typeof adminReviewsQuerySchema>;
