/**
 * Ratings and reviews (Phase 13).
 *
 * A patient reviews a consultation of theirs once it is COMPLETED, once, and
 * can change the review for REVIEW_EDIT_DAYS. The doctor's `rating` and
 * `totalReviews` are worked out again from the visible reviews in the same
 * transaction as every change, under a lock per doctor, so two reviews
 * written at the same moment cannot leave a stale average behind.
 */
import {
  AuditOutcome,
  ConsultationStatus,
  Prisma,
  UserRole,
  type Review,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import {
  ForbiddenError,
  NotFoundError,
  ReviewStateError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";
import {
  isUniqueViolation,
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import { PUBLIC_DOCTOR } from "../doctors/doctors.repository.js";
import { invalidateSearchCache } from "../search/search-cache.js";
import { editableUntil, type ReviewWithAuthor } from "./reviews.dto.js";
import type {
  AdminReviewsQuery,
  CreateReviewInput,
  HideReviewInput,
  UpdateReviewInput,
} from "./reviews.schemas.js";

type Tx = Prisma.TransactionClient;

const withAuthor = {
  patient: {
    select: { profile: { select: { firstName: true, lastName: true } } },
  },
} satisfies Prisma.ReviewInclude;

/**
 * Works the doctor's rating out again from their visible reviews. The
 * transaction-scoped advisory lock queues every change for one doctor, and
 * because it is taken before the change, each recount sees all the changes
 * committed before it (READ COMMITTED reads a fresh snapshot per statement).
 */
export async function lockDoctorRating(tx: Tx, doctorId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`doctor-rating:${doctorId}`}, 0))`;
}

export async function recalculateRating(tx: Tx, doctorId: string) {
  await tx.$executeRaw`
    UPDATE doctors d
    SET rating = s.avg, "totalReviews" = s.n, "updatedAt" = now()
    FROM (
      SELECT round(avg(rating)::numeric, 2) AS avg, count(*)::int AS n
      FROM reviews
      WHERE "doctorId" = ${doctorId}::uuid AND "hiddenAt" IS NULL
    ) s
    WHERE d.id = ${doctorId}::uuid`;
}

function audit(
  action: string,
  actor: { id: string; role: UserRole },
  review: Pick<Review, "id" | "doctorId" | "consultationId">,
  meta: RequestMeta,
  metadata: Record<string, unknown> = {},
) {
  return auditService.record({
    actorId: actor.id,
    actorRole: actor.role,
    action,
    resourceType: "Review",
    resourceId: review.id,
    outcome: AuditOutcome.SUCCESS,
    ...meta,
    metadata: {
      doctorId: review.doctorId,
      consultationId: review.consultationId,
      ...metadata,
    },
  });
}

export class ReviewsService {
  constructor(private readonly clock: Clock = systemClock) {}

  private run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTransactionRetry(() => prisma.$transaction(fn, TX_LIMITS));
  }

  async create(
    patientId: string,
    consultationId: string,
    input: CreateReviewInput,
    meta: RequestMeta = {},
  ): Promise<Review> {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      select: { id: true, patientId: true, doctorId: true, status: true },
    });
    if (!consultation) throw new NotFoundError("Consultation", consultationId);
    if (consultation.patientId !== patientId) {
      throw new ForbiddenError("You can only review your own consultations");
    }
    if (consultation.status !== ConsultationStatus.COMPLETED) {
      throw new ReviewStateError(
        "REVIEW_NOT_ALLOWED",
        "Only a completed consultation can be reviewed",
      );
    }

    let review: Review;
    const exists = () =>
      new ReviewStateError(
        "REVIEW_EXISTS",
        "This consultation already has a review; change that one instead",
      );
    try {
      review = await this.run(async (tx) => {
        await lockDoctorRating(tx, consultation.doctorId);
        // Every review of this consultation takes the same doctor's lock, so
        // this sees any that committed first. Checking here, rather than
        // waiting for the unique index, keeps an ordinary refusal out of the
        // database error log.
        const earlier = await tx.review.findUnique({
          where: { consultationId },
          select: { id: true },
        });
        if (earlier) throw exists();
        const created = await tx.review.create({
          data: {
            consultationId,
            doctorId: consultation.doctorId,
            patientId,
            rating: input.rating,
            comment: input.comment ?? null,
          },
        });
        await recalculateRating(tx, consultation.doctorId);
        return created;
      });
    } catch (err) {
      // The unique index stays the guarantee should a writer ever skip the lock.
      if (isUniqueViolation(err, "consultationId")) throw exists();
      throw err;
    }
    await audit(
      "REVIEW_CREATED",
      { id: patientId, role: UserRole.PATIENT },
      review,
      meta,
      { rating: review.rating },
    );
    await invalidateSearchCache("review created");
    return review;
  }

  async update(
    patientId: string,
    reviewId: string,
    input: UpdateReviewInput,
    meta: RequestMeta = {},
  ): Promise<Review> {
    const existing = await prisma.review.findUnique({
      where: { id: reviewId },
    });
    // Someone else's review is as invisible as a missing one.
    if (!existing || existing.patientId !== patientId) {
      throw new NotFoundError("Review", reviewId);
    }
    const now = this.clock.now();
    if (now >= editableUntil(existing)) {
      throw new ReviewStateError(
        "REVIEW_EDIT_WINDOW_CLOSED",
        "A review can only be changed in the 7 days after it was written",
      );
    }
    if (existing.hiddenAt) {
      throw new ReviewStateError(
        "REVIEW_HIDDEN",
        "This review was hidden by a moderator and can't be changed",
      );
    }

    const review = await this.run(async (tx) => {
      await lockDoctorRating(tx, existing.doctorId);
      // Re-checked under the lock: a moderator may have hidden it meanwhile.
      const { count } = await tx.review.updateMany({
        where: { id: reviewId, hiddenAt: null },
        data: {
          ...(input.rating !== undefined ? { rating: input.rating } : {}),
          ...(input.comment !== undefined ? { comment: input.comment } : {}),
          editedAt: now,
        },
      });
      if (count === 0) {
        throw new ReviewStateError(
          "REVIEW_HIDDEN",
          "This review was hidden by a moderator and can't be changed",
        );
      }
      await recalculateRating(tx, existing.doctorId);
      return tx.review.findUniqueOrThrow({ where: { id: reviewId } });
    });
    await audit(
      "REVIEW_UPDATED",
      { id: patientId, role: UserRole.PATIENT },
      review,
      meta,
      { previousRating: existing.rating, rating: review.rating },
    );
    await invalidateSearchCache("review updated");
    return review;
  }

  /** The visible reviews of a doctor the public can see, newest first. */
  async listForDoctor(
    doctorId: string,
    { page, limit }: { page: number; limit: number },
  ): Promise<{ items: ReviewWithAuthor[]; total: number }> {
    const doctor = await prisma.doctor.findFirst({
      where: { id: doctorId, ...PUBLIC_DOCTOR },
      select: { id: true },
    });
    if (!doctor) throw new NotFoundError("Doctor", doctorId);
    const where = { doctorId, hiddenAt: null };
    const [items, total] = await prisma.$transaction(
      [
        prisma.review.findMany({
          where,
          include: withAuthor,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.review.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total };
  }

  /**
   * The patient's review of one of their consultations, or null when they
   * have not written one. Someone else's consultation is refused as in
   * `create`.
   */
  async findMineFor(
    patientId: string,
    consultationId: string,
  ): Promise<Review | null> {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      select: { patientId: true },
    });
    if (!consultation) throw new NotFoundError("Consultation", consultationId);
    if (consultation.patientId !== patientId) {
      throw new ForbiddenError(
        "You can only see reviews of your own consultations",
      );
    }
    return prisma.review.findUnique({ where: { consultationId } });
  }

  async listMine(
    patientId: string,
    { page, limit }: { page: number; limit: number },
  ): Promise<{ items: Review[]; total: number }> {
    const where = { patientId };
    const [items, total] = await prisma.$transaction(
      [
        prisma.review.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.review.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total };
  }

  async listForAdmin(
    q: AdminReviewsQuery,
  ): Promise<{ items: ReviewWithAuthor[]; total: number }> {
    const where: Prisma.ReviewWhereInput = {
      ...(q.doctorId ? { doctorId: q.doctorId } : {}),
      ...(q.rating ? { rating: q.rating } : {}),
      ...(q.hidden === undefined
        ? {}
        : { hiddenAt: q.hidden ? { not: null } : null }),
    };
    const [items, total] = await prisma.$transaction(
      [
        prisma.review.findMany({
          where,
          include: withAuthor,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
        }),
        prisma.review.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total };
  }

  /** Takes a review out of the listing and the rating; the text is kept. */
  async hide(
    adminId: string,
    reviewId: string,
    input: HideReviewInput,
    meta: RequestMeta = {},
  ): Promise<ReviewWithAuthor> {
    return this.moderate(adminId, reviewId, meta, input.reason);
  }

  async unhide(
    adminId: string,
    reviewId: string,
    meta: RequestMeta = {},
  ): Promise<ReviewWithAuthor> {
    return this.moderate(adminId, reviewId, meta, null);
  }

  private async moderate(
    adminId: string,
    reviewId: string,
    meta: RequestMeta,
    reason: string | null,
  ): Promise<ReviewWithAuthor> {
    const existing = await prisma.review.findUnique({
      where: { id: reviewId },
    });
    if (!existing) throw new NotFoundError("Review", reviewId);
    const hide = reason !== null;

    const changed = await this.run(async (tx) => {
      await lockDoctorRating(tx, existing.doctorId);
      const { count } = await tx.review.updateMany({
        where: { id: reviewId, hiddenAt: hide ? null : { not: null } },
        data: hide
          ? {
              hiddenAt: this.clock.now(),
              hiddenReason: reason,
              hiddenById: adminId,
            }
          : { hiddenAt: null, hiddenReason: null, hiddenById: null },
      });
      if (count > 0) await recalculateRating(tx, existing.doctorId);
      return count > 0;
    });
    // Hiding a hidden review (or showing a visible one) changes nothing.
    if (changed) {
      await audit(
        hide ? "REVIEW_HIDDEN" : "REVIEW_UNHIDDEN",
        { id: adminId, role: UserRole.ADMIN },
        existing,
        meta,
        hide ? { reason } : {},
      );
      await invalidateSearchCache(hide ? "review hidden" : "review shown");
    }
    return prisma.review.findUniqueOrThrow({
      where: { id: reviewId },
      include: withAuthor,
    });
  }
}

export const reviewsService = new ReviewsService();
