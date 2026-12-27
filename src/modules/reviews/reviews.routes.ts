/**
 * Review routes (Phase 13). Mounted at the API root because they hang off
 * consultations, doctors and the review itself; moderation is mounted
 * inside the admin routes, whose hooks require an MFA-verified admin.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { paginated, success } from "../../shared/http/response-schemas.js";
import { idParams } from "../../shared/validation/schemas.js";
import {
  adminReviewSchema,
  myReviewSchema,
  publicReviewSchema,
  toAdminReview,
  toMyReview,
  toPublicReview,
} from "./reviews.dto.js";
import {
  adminReviewsQuerySchema,
  createReviewSchema,
  hideReviewSchema,
  reviewsQuerySchema,
  updateReviewSchema,
} from "./reviews.schemas.js";
import { reviewsService } from "./reviews.service.js";

const tags = ["Reviews"];
const patientOnly = [authenticateToken, requireRoles([UserRole.PATIENT])];

export function pageOf<T>(
  request: FastifyRequest,
  { page, limit }: { page: number; limit: number },
  { items, total }: { items: T[]; total: number },
) {
  return {
    success: true as const,
    data: items,
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    correlationId: request.correlationId,
  };
}

export async function reviewsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const myReview = success(z.object({ review: myReviewSchema }));

  app.post(
    "/consultations/:id/review",
    {
      schema: {
        tags,
        params: idParams,
        body: createReviewSchema,
        response: { 201: myReview },
      },
      preHandler: patientOnly,
    },
    async (request, reply) => {
      const review = await reviewsService.create(
        request.user!.userId,
        request.params.id,
        request.body,
        requestMeta(request),
      );
      return reply.status(201).send({
        success: true as const,
        data: { review: toMyReview(review) },
        correlationId: request.correlationId,
      });
    },
  );

  // "My review of this consultation", or null before one is written.
  app.get(
    "/consultations/:id/review",
    {
      schema: {
        tags,
        params: idParams,
        response: {
          200: success(z.object({ review: myReviewSchema.nullable() })),
        },
      },
      preHandler: patientOnly,
    },
    async (request, reply) => {
      const review = await reviewsService.findMineFor(
        request.user!.userId,
        request.params.id,
      );
      return reply.status(200).send({
        success: true as const,
        data: { review: review ? toMyReview(review) : null },
        correlationId: request.correlationId,
      });
    },
  );

  app.patch(
    "/reviews/:id",
    {
      schema: {
        tags,
        params: idParams,
        body: updateReviewSchema,
        response: { 200: myReview },
      },
      preHandler: patientOnly,
    },
    async (request, reply) => {
      const review = await reviewsService.update(
        request.user!.userId,
        request.params.id,
        request.body,
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data: { review: toMyReview(review) },
        correlationId: request.correlationId,
      });
    },
  );

  app.get(
    "/reviews/mine",
    {
      schema: {
        tags,
        querystring: reviewsQuerySchema,
        response: { 200: paginated(myReviewSchema) },
      },
      preHandler: patientOnly,
    },
    async (request, reply) => {
      const found = await reviewsService.listMine(
        request.user!.userId,
        request.query,
      );
      return reply.status(200).send(
        pageOf(request, request.query, {
          items: found.items.map(toMyReview),
          total: found.total,
        }),
      );
    },
  );

  // Public, like the doctor's profile.
  app.get(
    "/doctors/:id/reviews",
    {
      schema: {
        tags,
        params: idParams,
        querystring: reviewsQuerySchema,
        response: { 200: paginated(publicReviewSchema) },
      },
    },
    async (request, reply) => {
      const found = await reviewsService.listForDoctor(
        request.params.id,
        request.query,
      );
      return reply.status(200).send(
        pageOf(request, request.query, {
          items: found.items.map(toPublicReview),
          total: found.total,
        }),
      );
    },
  );
}

/** Moderation; mounted inside the admin routes. */
export async function adminReviewRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const adminTags = ["Admin"];
  const reviewResponse = success(z.object({ review: adminReviewSchema }));

  app.get(
    "/reviews",
    {
      schema: {
        tags: adminTags,
        querystring: adminReviewsQuerySchema,
        response: { 200: paginated(adminReviewSchema) },
      },
    },
    async (request, reply) => {
      const found = await reviewsService.listForAdmin(request.query);
      return reply.status(200).send(
        pageOf(request, request.query, {
          items: found.items.map(toAdminReview),
          total: found.total,
        }),
      );
    },
  );

  app.post(
    "/reviews/:id/hide",
    {
      schema: {
        tags: adminTags,
        params: idParams,
        body: hideReviewSchema,
        response: { 200: reviewResponse },
      },
    },
    async (request, reply) => {
      const review = await reviewsService.hide(
        request.user!.userId,
        request.params.id,
        request.body,
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data: { review: toAdminReview(review) },
        correlationId: request.correlationId,
      });
    },
  );

  app.post(
    "/reviews/:id/unhide",
    {
      schema: {
        tags: adminTags,
        params: idParams,
        response: { 200: reviewResponse },
      },
    },
    async (request, reply) => {
      const review = await reviewsService.unhide(
        request.user!.userId,
        request.params.id,
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data: { review: toAdminReview(review) },
        correlationId: request.correlationId,
      });
    },
  );
}
