import { FastifyRequest, FastifyReply } from "fastify";
import { paymentsService, PaymentsService } from "./payments.service.js";
import type {
  InitiatePaymentInput,
  SandboxCompleteInput,
} from "./payments.schemas.js";
import { SIGNATURE_HEADER } from "./webhook-signature.js";

function userOf(request: FastifyRequest) {
  return { userId: request.user!.userId, role: request.user!.role };
}

export class PaymentsController {
  constructor(private service: PaymentsService = paymentsService) {}

  initiate = async (
    request: FastifyRequest<{ Body: InitiatePaymentInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.initiatePayment(
      request.body.consultationId,
      userOf(request),
      {
        ipAddress: request.ip,
        userAgent: request.headers["user-agent"],
        correlationId: request.correlationId,
      },
    );
    return reply.status(200).send({
      success: true,
      message: "Payment started",
      data: result,
      correlationId: request.correlationId,
    });
  };

  getForConsultation = async (
    request: FastifyRequest<{ Params: { consultationId: string } }>,
    reply: FastifyReply,
  ) => {
    const payment = await this.service.getPaymentForConsultation(
      request.params.consultationId,
      userOf(request),
    );
    return reply.status(200).send({
      success: true,
      data: { payment },
      correlationId: request.correlationId,
    });
  };

  /** The body is the raw Buffer (see the webhook context in payments.routes). */
  webhook = async (request: FastifyRequest, reply: FastifyReply) => {
    const raw = Buffer.isBuffer(request.body) ? request.body : undefined;
    const result = await this.service.processWebhook(
      raw,
      request.headers[SIGNATURE_HEADER],
      request.headers["content-type"],
    );
    return reply.status(200).send({ received: true, status: result.status });
  };

  /**
   * Sandbox: signs the event a provider would send and posts it to the real
   * webhook route, so it takes exactly the production path.
   */
  sandboxComplete =
    (webhookUrl: string) =>
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: SandboxCompleteInput;
      }>,
      reply: FastifyReply,
    ) => {
      const { raw, signature } = await this.service.buildSandboxEvent(
        request.params.id,
        userOf(request),
        request.body,
      );
      const res = await request.server.inject({
        method: "POST",
        url: webhookUrl,
        headers: {
          "content-type": "application/json",
          [SIGNATURE_HEADER]: signature,
          "x-correlation-id": request.correlationId,
        },
        payload: raw,
      });
      return reply
        .status(res.statusCode)
        .header("content-type", "application/json; charset=utf-8")
        .send(res.body);
    };
}

export const paymentsController = new PaymentsController();
