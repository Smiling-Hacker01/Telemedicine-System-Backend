import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { paymentsController } from "./payments.controller.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import {
  initiatePaymentSchema,
  type InitiatePaymentInput,
} from "./payments.schemas.js";

const tags = ["Payments"];

export async function paymentsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Initiate payment (requires authentication)
  app.post<{ Body: InitiatePaymentInput }>(
    "/initiate",
    {
      schema: { tags, body: initiatePaymentSchema },
      preHandler: [authenticateToken],
    },
    paymentsController.initiate,
  );

  // Webhook handler (HMAC signature verification inside service).
  // The body is validated after signature verification (Phase 4 reworks this
  // to verify against the raw request bytes).
  app.post("/webhook", { schema: { tags } }, paymentsController.webhook);
}
