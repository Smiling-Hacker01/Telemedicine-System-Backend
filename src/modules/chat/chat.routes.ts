import type { FastifyInstance, FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { UpgradeRequiredError } from "../../shared/errors/app-error.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { success } from "../../shared/http/response-schemas.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import { ChatGateway, MAX_FRAME_BYTES } from "./chat.gateway.js";
import { ChatHub } from "./chat-hub.js";
import { chatService } from "./chat.service.js";
import {
  chatTicketSchema,
  CLOSE,
  messageHistoryQuerySchema,
  messageSchema,
  sendMessageSchema,
} from "./chat.schemas.js";

declare module "fastify" {
  interface FastifyInstance {
    chatHub: ChatHub;
  }
}

const userOf = (request: FastifyRequest) => ({
  userId: request.user!.userId,
  role: request.user!.role,
});

/** Under /consultations. The service refuses (and audits) outsiders. */
export async function chatRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const tags = ["Consultations"];
  const preHandler = [authenticateToken];
  const messageResponse = success(z.object({ message: messageSchema }));

  app.post(
    "/:id/chat-ticket",
    {
      schema: {
        tags,
        params: idParams,
        response: { 201: success(chatTicketSchema) },
      },
      preHandler,
    },
    async (request, reply) => {
      const { ticket, expiresAt } = await chatService.createTicket(
        request.params.id,
        { ...userOf(request), tokenVersion: request.user!.tokenVersion },
        requestMeta(request),
      );
      // The ticket is a credential: never cache it.
      reply.header("cache-control", "no-store");
      return reply.status(201).send({
        success: true as const,
        data: {
          ticket,
          path: `/ws/consultations/${request.params.id}?ticket=${ticket}`,
          expiresAt,
        },
        correlationId: request.correlationId,
      });
    },
  );

  app.get(
    "/:id/messages",
    {
      schema: {
        tags,
        params: idParams,
        querystring: messageHistoryQuerySchema,
        response: {
          200: success(
            z.object({
              /** Oldest first. */
              messages: z.array(messageSchema),
              /** More lie beyond this page, in the direction asked for. */
              hasMore: z.boolean(),
            }),
          ),
        },
      },
      preHandler,
    },
    async (request, reply) => {
      const data = await chatService.getMessages(
        request.params.id,
        userOf(request),
        request.query,
        requestMeta(request),
      );
      return reply.status(200).send({
        success: true as const,
        data,
        correlationId: request.correlationId,
      });
    },
  );

  // For a client whose socket is down; connected ones still get it live.
  app.post(
    "/:id/messages",
    {
      schema: {
        tags,
        params: idParams,
        body: sendMessageSchema,
        response: { 200: messageResponse, 201: messageResponse },
      },
      preHandler,
    },
    async (request, reply) => {
      const { message, created } = await chatService.sendMessage(
        request.params.id,
        userOf(request),
        request.body,
        requestMeta(request),
      );
      return reply.status(created ? 201 : 200).send({
        success: true as const,
        data: { message },
        correlationId: request.correlationId,
      });
    },
  );
}

/** How long clients get to close politely when the server stops. */
const SHUTDOWN_GRACE_MS = 2000;

/** The socket itself, outside /api/v1. */
export async function registerChatSocket(app: FastifyInstance) {
  await app.register(websocket, {
    options: { maxPayload: MAX_FRAME_BYTES },
    preClose: (done) => {
      const server = app.websocketServer;
      for (const client of server.clients) {
        client.close(CLOSE.GOING_AWAY, "The server is restarting");
      }
      const cutOff = setTimeout(() => {
        for (const client of server.clients) client.terminate();
      }, SHUTDOWN_GRACE_MS);
      server.close(() => {
        clearTimeout(cutOff);
        done();
      });
    },
  });

  const hub = new ChatHub();
  const gateway = new ChatGateway(hub);
  app.decorate("chatHub", hub);
  app.addHook("onClose", () => hub.close());

  // Declared once the plugin above is loaded, or it would be a plain GET.
  await app.register(async (sockets) => {
    sockets.route<{
      Params: { id: string };
      Querystring: { ticket?: unknown };
    }>({
      method: "GET",
      url: "/ws/consultations/:id",
      // Bad input closes the socket with a code the client can read, so there
      // is no request schema. OpenAPI can't describe sockets: the protocol is
      // in docs/operations.md.
      schema: { hide: true },
      wsHandler: (socket, request) => gateway.accept(socket, request),
      handler: async (_request, reply) => {
        reply.header("connection", "Upgrade").header("upgrade", "websocket");
        throw new UpgradeRequiredError();
      },
    });
  });
}
