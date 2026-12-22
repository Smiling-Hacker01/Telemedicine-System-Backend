/**
 * What goes out about a review. The public sees the first name and the
 * initial of the last name, never the patient's id; the moderation reason is
 * for the author and administrators.
 */
import { z } from "zod";
import type { Review } from "@prisma/client";
import { dateTime } from "../../shared/http/response-schemas.js";

export const REVIEW_EDIT_DAYS = 7;
const DAY_MS = 24 * 3600_000;

export const publicReviewSchema = z.object({
  id: z.string(),
  rating: z.number().int(),
  comment: z.string().nullable(),
  /** "Asha K." */
  authorName: z.string(),
  createdAt: dateTime,
  edited: z.boolean(),
});

export const myReviewSchema = z.object({
  id: z.string(),
  consultationId: z.string(),
  doctorId: z.string(),
  rating: z.number().int(),
  comment: z.string().nullable(),
  createdAt: dateTime,
  editedAt: dateTime.nullable(),
  /** After this, the review can no longer be changed. */
  editableUntil: dateTime,
  hidden: z.boolean(),
  hiddenReason: z.string().nullable(),
});

export const adminReviewSchema = myReviewSchema.extend({
  patientId: z.string(),
  authorName: z.string(),
  hiddenAt: dateTime.nullable(),
  hiddenById: z.string().nullable(),
});

type Named = { firstName: string; lastName: string } | null | undefined;

/** First name and last initial; "Patient" when no profile is left. */
export function authorName(profile: Named): string {
  const first = profile?.firstName.trim();
  if (!first) return "Patient";
  const initial = profile?.lastName.trim().charAt(0).toUpperCase();
  return initial ? `${first} ${initial}.` : first;
}

export function editableUntil(review: Pick<Review, "createdAt">): Date {
  return new Date(review.createdAt.getTime() + REVIEW_EDIT_DAYS * DAY_MS);
}

export type ReviewWithAuthor = Review & {
  patient: { profile: Named };
};

export function toPublicReview(r: ReviewWithAuthor) {
  return {
    id: r.id,
    rating: r.rating,
    comment: r.comment,
    authorName: authorName(r.patient.profile),
    createdAt: r.createdAt,
    edited: r.editedAt !== null,
  };
}

export function toMyReview(r: Review) {
  return {
    id: r.id,
    consultationId: r.consultationId,
    doctorId: r.doctorId,
    rating: r.rating,
    comment: r.comment,
    createdAt: r.createdAt,
    editedAt: r.editedAt,
    editableUntil: editableUntil(r),
    hidden: r.hiddenAt !== null,
    hiddenReason: r.hiddenReason,
  };
}

export function toAdminReview(r: ReviewWithAuthor) {
  return {
    ...toMyReview(r),
    patientId: r.patientId,
    authorName: authorName(r.patient.profile),
    hiddenAt: r.hiddenAt,
    hiddenById: r.hiddenById,
  };
}
