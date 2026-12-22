import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole, type PaymentStatus } from "@prisma/client";
import { paymentsController } from "./payments.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import {
  consultationIdParams,
  idParams,
} from "../../shared/validation/schemas.js";
import {
  initiatePaymentSchema,
  myPaymentsQuerySchema,
  sandboxCompleteSchema,
  type InitiatePaymentInput,
  type SandboxCompleteInput,
} from "./payments.schemas.js";
import { sandboxEnabled } from "./payments.service.js";
import { z } from "zod";
import { paginated, success } from "../../shared/http/response-schemas.js";
import {
  consultationPaymentSchema,
  initiatedPaymentSchema,
  invoiceSchema,
  paymentRecordSchema,
  webhookAckSchema,
} from "./payments.dto.js";

const tags = ["Payments"];
/** Webhook bodies are small; anything bigger is not from the provider. */
const WEBHOOK_BODY_LIMIT = 64 * 1024;

export async function paymentsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post<{ Body: InitiatePaymentInput }>(
    "/initiate",
    {
      schema: {
        tags,
        body: initiatePaymentSchema,
        response: { 200: success(initiatedPaymentSchema) },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.PATIENT])],
    },
    paymentsController.initiate,
  );

  app.get<{ Params: { consultationId: string } }>(
    "/consultation/:consultationId",
    {
      schema: {
        tags,
        params: consultationIdParams,
        response: {
          200: success(z.object({ payment: consultationPaymentSchema })),
        },
      },
      preHandler: [authenticateToken],
    },
    paymentsController.getForConsultation,
  );

  // The patient's payment history (Phase 12)
  app.get<{
    Querystring: { page: number; limit: number; status?: PaymentStatus };
  }>(
    "/my",
    {
      schema: {
        tags,
        querystring: myPaymentsQuerySchema,
        response: { 200: paginated(paymentRecordSchema) },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.PATIENT])],
    },
    paymentsController.listMine,
  );

  app.get<{ Params: { consultationId: string } }>(
    "/consultation/:consultationId/invoice",
    {
      schema: {
        tags,
        params: consultationIdParams,
        response: { 200: success(z.object({ invoice: invoiceSchema })) },
      },
      preHandler: [authenticateToken],
    },
    paymentsController.getInvoice,
  );

  // The webhook gets its own context whose only body parser keeps the raw
  // bytes: the signature is checked over exactly what was received (QA-22),
  // and JSON is parsed only after that.
  await fastify.register(async (webhook) => {
    webhook.removeAllContentTypeParsers();
    webhook.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: WEBHOOK_BODY_LIMIT },
      (_request, body, done) => done(null, body),
    );
    webhook.post(
      "/webhook",
      { schema: { tags, response: { 200: webhookAckSchema } } },
      paymentsController.webhook,
    );
  });

  if (sandboxEnabled()) {
    app.post<{ Params: { id: string }; Body: SandboxCompleteInput }>(
      "/sandbox/:id/complete",
      {
        schema: { tags, params: idParams, body: sandboxCompleteSchema },
        preHandler: [
          authenticateToken,
          requireRoles([UserRole.PATIENT, UserRole.ADMIN]),
        ],
      },
      paymentsController.sandboxComplete(`${fastify.prefix}/webhook`),
    );
  }
}
