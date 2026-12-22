import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requestMeta } from "../../shared/http/request-meta.js";
import { dateTime, success } from "../../shared/http/response-schemas.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import { videoService, type VideoService } from "./video.service.js";

export const roomAccessSchema = z.object({
  /** Where the LiveKit client connects. */
  url: z.string(),
  token: z.string(),
  roomName: z.string(),
  identity: z.string(),
  /** False for an audio consultation: only a microphone can be published. */
  allowVideo: z.boolean(),
  expiresAt: dateTime,
});

/** Under /consultations. The service refuses (and audits) outsiders. */
export async function consultationCallRoutes(
  fastify: FastifyInstance,
  opts: { service?: VideoService } = {},
) {
  const service = opts.service ?? videoService;
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.post(
    "/:id/room-token",
    {
      schema: {
        tags: ["Consultations"],
        params: idParams,
        response: { 200: success(z.object({ room: roomAccessSchema })) },
      },
      preHandler: [authenticateToken],
    },
    async (request, reply) => {
      const room = await service.issueRoomToken(
        request.params.id,
        { userId: request.user!.userId, role: request.user!.role },
        requestMeta(request),
      );
      // The token is a credential: never cache it.
      reply.header("cache-control", "no-store");
      return reply.status(200).send({
        success: true as const,
        data: { room },
        correlationId: request.correlationId,
      });
    },
  );
}

const WEBHOOK_BODY_LIMIT = 64 * 1024;
/** One media server reports every call, so the per-client limit is far too low. */
const WEBHOOK_MAX_PER_MINUTE = 6000;

export async function videoWebhookRoutes(fastify: FastifyInstance) {
  // The signature covers the exact bytes received (as for payments, QA-22).
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: WEBHOOK_BODY_LIMIT },
    (_request, body, done) => done(null, body),
  );
  fastify.post(
    "/livekit",
    {
      config: {
        rateLimit: { max: WEBHOOK_MAX_PER_MINUTE, timeWindow: "1 minute" },
      },
      schema: {
        tags: ["Webhooks"],
        response: {
          200: z.object({
            received: z.literal(true),
            status: z.enum(["recorded", "duplicate", "ignored"]),
          }),
        },
      },
    },
    async (request, reply) => {
      const status = await videoService.processWebhook(
        Buffer.isBuffer(request.body) ? request.body : undefined,
        request.headers.authorization,
      );
      return reply.status(200).send({ received: true, status });
    },
  );
}
