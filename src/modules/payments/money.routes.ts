/**
 * Money routes of Phase 12: a doctor's earnings, and what administrators do
 * with refunds, disputes and payouts. Payment routes for patients are in
 * payments.routes.ts.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UserRole } from "@prisma/client";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idempotencyMiddleware } from "../../shared/middleware/idempotency.middleware.js";
import { ValidationError } from "../../shared/errors/app-error.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { paginated, success } from "../../shared/http/response-schemas.js";
import { idParams, pagination } from "../../shared/validation/schemas.js";
import { disputesService } from "./disputes.service.js";
import { ledgerService } from "./ledger.service.js";
import {
  adminPaymentRecordSchema,
  adminRefundSchema,
  disputeSchema,
  doctorBalanceSchema,
  earningsSummarySchema,
  ledgerEntrySchema,
  payoutSchema,
  toAdminRefund,
  toLedgerEntry,
  toPaymentRecord,
} from "./payments.dto.js";
import {
  adminPaymentsQuerySchema,
  disputesQuerySchema,
  earningsQuerySchema,
  payoutsQuerySchema,
  recordDisputeSchema,
  recordPayoutSchema,
  refundRequestSchema,
  updateDisputeSchema,
} from "./payments.schemas.js";
import { paymentsService } from "./payments.service.js";
import { refundsService } from "./refunds.service.js";

const tags = ["Payments"];

function page<T>(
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

/** Mounted under /doctors. */
export async function doctorEarningsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const preHandler = [authenticateToken, requireRoles([UserRole.DOCTOR])];

  app.get(
    "/me/earnings",
    {
      schema: {
        tags,
        querystring: earningsQuerySchema,
        response: { 200: paginated(ledgerEntrySchema) },
      },
      preHandler,
    },
    async (request, reply) => {
      const doctorId = await ledgerService.doctorIdOf(request.user!.userId);
      const { items, total } = await ledgerService.listEntries(
        doctorId,
        request.query,
      );
      return reply.status(200).send(
        page(request, request.query, {
          items: items.map(toLedgerEntry),
          total,
        }),
      );
    },
  );

  app.get(
    "/me/earnings/summary",
    {
      schema: {
        tags,
        response: {
          200: success(z.object({ earnings: earningsSummarySchema })),
        },
      },
      preHandler,
    },
    async (request, reply) => {
      const doctorId = await ledgerService.doctorIdOf(request.user!.userId);
      return reply.status(200).send({
        success: true as const,
        data: { earnings: await ledgerService.summary(doctorId) },
        correlationId: request.correlationId,
      });
    },
  );

  app.get(
    "/me/payouts",
    {
      schema: {
        tags,
        querystring: z.object(pagination(100, 20)),
        response: { 200: paginated(payoutSchema) },
      },
      preHandler,
    },
    async (request, reply) => {
      const doctorId = await ledgerService.doctorIdOf(request.user!.userId);
      const found = await ledgerService.listPayouts({
        ...request.query,
        doctorId,
      });
      return reply.status(200).send(page(request, request.query, found));
    },
  );
}

/** Mounted inside the admin routes, whose hooks require an MFA-verified admin. */
export async function adminMoneyRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/payments",
    {
      schema: {
        tags,
        querystring: adminPaymentsQuerySchema,
        response: { 200: paginated(adminPaymentRecordSchema) },
      },
    },
    async (request, reply) => {
      const { items, total } = await paymentsService.listPayments(
        request.query,
      );
      return reply.status(200).send(
        page(request, request.query, {
          items: items.map(toPaymentRecord),
          total,
        }),
      );
    },
  );

  // Refunding twice is the one mistake that costs money: the key is required.
  app.post(
    "/payments/:id/refund",
    {
      schema: {
        tags,
        params: idParams,
        body: refundRequestSchema,
        response: { 202: success(z.object({ refund: adminRefundSchema })) },
      },
      preHandler: idempotencyMiddleware,
    },
    async (request, reply) => {
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || key.trim() === "") {
        throw new ValidationError("Send an Idempotency-Key header");
      }
      const refund = await refundsService.request(
        request.user!.userId,
        request.params.id,
        request.body,
        key.trim(),
        requestMeta(request),
      );
      return reply.status(202).send({
        success: true as const,
        message: "The refund is on its way to the payment provider",
        data: { refund: toAdminRefund(refund) },
        correlationId: request.correlationId,
      });
    },
  );

  const disputeResponse = success(z.object({ dispute: disputeSchema }));
  app.get(
    "/disputes",
    {
      schema: {
        tags,
        querystring: disputesQuerySchema,
        response: { 200: paginated(disputeSchema) },
      },
    },
    async (request, reply) =>
      reply
        .status(200)
        .send(
          page(
            request,
            request.query,
            await disputesService.list(request.query),
          ),
        ),
  );
  app.post(
    "/payments/:id/disputes",
    {
      schema: {
        tags,
        params: idParams,
        body: recordDisputeSchema,
        response: { 201: disputeResponse },
      },
      preHandler: idempotencyMiddleware,
    },
    async (request, reply) => {
      const dispute = await disputesService.record(
        request.user!.userId,
        request.params.id,
        request.body,
        requestMeta(request),
      );
      return reply.status(201).send({
        success: true as const,
        data: { dispute },
        correlationId: request.correlationId,
      });
    },
  );
  app.patch(
    "/disputes/:id",
    {
      schema: {
        tags,
        params: idParams,
        body: updateDisputeSchema,
        response: { 200: disputeResponse },
      },
    },
    async (request, reply) => {
      const dispute = await disputesService.update(
        request.user!.userId,
        request.params.id,
        request.body,
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data: { dispute },
        correlationId: request.correlationId,
      });
    },
  );

  app.get(
    "/payouts/balances",
    {
      schema: {
        tags,
        querystring: z.object(pagination(100, 20)),
        response: { 200: paginated(doctorBalanceSchema) },
      },
    },
    async (request, reply) =>
      reply
        .status(200)
        .send(
          page(
            request,
            request.query,
            await ledgerService.balances(request.query),
          ),
        ),
  );
  app.get(
    "/payouts",
    {
      schema: {
        tags,
        querystring: payoutsQuerySchema,
        response: { 200: paginated(payoutSchema) },
      },
    },
    async (request, reply) =>
      reply
        .status(200)
        .send(
          page(
            request,
            request.query,
            await ledgerService.listPayouts(request.query),
          ),
        ),
  );
  app.post(
    "/payouts",
    {
      schema: {
        tags,
        body: recordPayoutSchema,
        response: { 201: success(z.object({ payout: payoutSchema })) },
      },
      preHandler: idempotencyMiddleware,
    },
    async (request, reply) => {
      const payout = await ledgerService.recordPayout(
        request.user!.userId,
        request.body,
        requestMeta(request),
      );
      return reply.status(201).send({
        success: true as const,
        data: { payout },
        correlationId: request.correlationId,
      });
    },
  );
}
