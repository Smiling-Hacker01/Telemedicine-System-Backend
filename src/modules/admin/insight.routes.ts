/**
 * Admin insight routes (Phase 13), mounted inside the admin routes (an
 * MFA-verified admin), and the doctor's own earnings over time.
 */
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AuditOutcome, UserRole } from "@prisma/client";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { decimalString, success } from "../../shared/http/response-schemas.js";
import {
  INTERVALS,
  timeSeriesQuerySchema,
} from "../../shared/analytics/time-series.js";
import { auditService } from "../../shared/security/audit.service.js";
import { ledgerService } from "../payments/ledger.service.js";
import {
  auditCsv,
  auditExportQuerySchema,
  earningsSeries,
  revenueSeries,
} from "./insight.service.js";

const seriesEcho = {
  from: z.string(),
  to: z.string(),
  interval: z.enum(INTERVALS),
  timeZone: z.string(),
  currency: z.string(),
};

const revenueFigures = {
  bookings: z.number().int(),
  completed: z.number().int(),
  cancelled: z.number().int(),
  payments: z.number().int(),
  gross: decimalString,
  refunded: decimalString,
  disputesLost: decimalString,
  netRevenue: decimalString,
};
export const revenueSeriesSchema = z.object({
  ...seriesEcho,
  /** One per bucket, in order; `start` is the bucket's first day (YYYY-MM-DD). */
  buckets: z.array(z.object({ start: z.string(), ...revenueFigures })),
  totals: z.object(revenueFigures),
});

const earningsFigures = {
  consultations: z.number().int(),
  earned: decimalString,
  reversed: decimalString,
  net: decimalString,
};
export const earningsSeriesSchema = z.object({
  ...seriesEcho,
  buckets: z.array(z.object({ start: z.string(), ...earningsFigures })),
  totals: z.object(earningsFigures),
});

export async function adminInsightRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const tags = ["Admin"];

  app.get(
    "/analytics/timeseries",
    {
      schema: {
        tags,
        querystring: timeSeriesQuerySchema,
        response: { 200: success(z.object({ series: revenueSeriesSchema })) },
      },
    },
    async (request, reply) =>
      reply.status(200).send({
        success: true as const,
        data: { series: await revenueSeries(request.query) },
        correlationId: request.correlationId,
      }),
  );

  // Streams: memory stays flat however many rows match.
  app.get(
    "/audit-logs/export",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags,
        querystring: auditExportQuerySchema,
        response: {
          200: z.any().describe("The matching audit entries as text/csv"),
        },
      },
    },
    async (request, reply) => {
      const q = request.query;
      // Who took a copy of the audit trail is itself worth keeping.
      await auditService.record({
        actorId: request.user!.userId,
        actorRole: UserRole.ADMIN,
        action: "ADMIN_AUDIT_LOG_EXPORTED",
        resourceType: "AuditLog",
        outcome: AuditOutcome.SUCCESS,
        ...requestMeta(request),
        metadata: { ...q },
      });
      const day = (iso: string) => iso.slice(0, 10);
      return reply
        .status(200)
        .header("content-type", "text/csv; charset=utf-8")
        .header(
          "content-disposition",
          `attachment; filename="audit-log_${day(q.from)}_${day(q.to)}.csv"`,
        )
        .header("cache-control", "no-store")
        .send(Readable.from(auditCsv(q)));
    },
  );
}

/** Mounted under /doctors. */
export async function doctorEarningsSeriesRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.get(
    "/me/earnings/timeseries",
    {
      schema: {
        tags: ["Payments"],
        querystring: timeSeriesQuerySchema,
        response: { 200: success(z.object({ series: earningsSeriesSchema })) },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.DOCTOR])],
    },
    async (request, reply) => {
      const doctorId = await ledgerService.doctorIdOf(request.user!.userId);
      return reply.status(200).send({
        success: true as const,
        data: { series: await earningsSeries(doctorId, request.query) },
        correlationId: request.correlationId,
      });
    },
  );
}
