/**
 * The chat socket: `GET /ws/consultations/:id?ticket=...` (Phase 11).
 * The frames are described in chat.schemas.ts and docs/operations.md.
 */
import type { FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { AppError } from "../../shared/errors/app-error.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { getAuthState } from "../../shared/security/auth-state.js";
import { publishConsultationEvent } from "../consultations/consultation-events.js";
import { canCommunicate } from "../consultations/open-window.js";
import {
  ChatConnection,
  MAX_SOCKETS_PER_USER,
  type ChatHub,
} from "./chat-hub.js";
import { redeemTicket } from "./chat-tickets.js";
import { chatService, type ChatService } from "./chat.service.js";
import { clientFrameSchema, CLOSE } from "./chat.schemas.js";

/**
 * A larger frame closes the socket (1009). A message of the greatest length
 * fits, however its characters are encoded.
 */
export const MAX_FRAME_BYTES = 32 * 1024;
/** Frames waiting for earlier ones to finish. */
const MAX_QUEUED_FRAMES = 50;
/** All frames of one socket, invalid ones and typing included. */
export const MAX_FRAMES_PER_MINUTE = 300;
/** Typing notices are passed on at most this often. */
const TYPING_INTERVAL_MS = 1000;

export type SocketRequest = FastifyRequest<{
  Params: { id: string };
  Querystring: { ticket?: unknown };
}>;

type CloseSocket = (code: number, reason: string) => void;

export class ChatGateway {
  private readonly lastTyping = new WeakMap<ChatConnection, number>();

  constructor(
    private readonly hub: ChatHub,
    private readonly service: ChatService = chatService,
  ) {}

  /**
   * Takes over a new socket. The listeners go on before anything is awaited,
   * because the client may send its first frames right away.
   */
  accept(socket: WebSocket, request: SocketRequest): void {
    let connection: ChatConnection | null = null;
    let closed = false;
    let queued = 0;
    let windowStart = Date.now();
    let framesInWindow = 0;

    const close: CloseSocket = (code, reason) => {
      closed = true;
      socket.close(code, reason);
    };
    const failed = (err: unknown) => {
      logger.error(
        { err, consultationId: request.params.id },
        "Chat connection failed",
      );
      close(CLOSE.INTERNAL, "Internal error");
    };

    // Frames run one at a time, after the connection is let in, so messages
    // are stored in the order they were sent.
    let work: Promise<void> = this.open(
      socket,
      request,
      close,
      () => closed,
    ).then((conn) => {
      connection = conn;
    }, failed);

    socket.on("message", (data, isBinary) => {
      if (closed) return;
      if (Date.now() - windowStart >= 60_000) {
        windowStart = Date.now();
        framesInWindow = 0;
      }
      framesInWindow++;
      if (
        framesInWindow > MAX_FRAMES_PER_MINUTE ||
        queued >= MAX_QUEUED_FRAMES
      ) {
        close(CLOSE.TOO_MANY, "Too many frames");
        return;
      }
      queued++;
      work = work
        .then(async () => {
          if (connection && !closed) {
            await this.handle(connection, request, data, isBinary);
          }
        })
        .catch(failed)
        .finally(() => {
          queued--;
        });
    });
    // A protocol violation (a frame that is too large, say): ws closes the
    // socket itself, with the right code.
    socket.on("error", (err) =>
      logger.warn({ error: err.message }, "Chat socket error"),
    );
    socket.on("close", () => {
      closed = true;
      if (connection) this.hub.leave(connection);
    });
  }

  /** Checks the ticket and joins the hub. Null when the socket was turned away. */
  private async open(
    socket: WebSocket,
    request: SocketRequest,
    close: CloseSocket,
    isClosed: () => boolean,
  ): Promise<ChatConnection | null> {
    const session = await redeemTicket(request.query.ticket);
    const state = session && (await getAuthState(session.userId));
    if (
      !session ||
      session.consultationId !== request.params.id ||
      !state?.isActive ||
      state.tokenVersion !== session.tokenVersion
    ) {
      close(CLOSE.UNAUTHORIZED, "The ticket is invalid or has expired");
      return null;
    }
    if (this.hub.countFor(session.userId) >= MAX_SOCKETS_PER_USER) {
      close(CLOSE.TOO_MANY, "Too many open connections");
      return null;
    }

    const connection = new ChatConnection(socket, session);
    let admitted = false;
    try {
      try {
        await this.hub.join(connection);
      } catch (err) {
        logger.error({ err }, "Could not subscribe to consultation events");
        close(CLOSE.TRY_AGAIN, "Live chat is temporarily unavailable");
        return null;
      }

      // Read after subscribing: whatever changes from here on is announced.
      const c = await prisma.consultation.findUniqueOrThrow({
        where: { id: session.consultationId },
        select: {
          status: true,
          scheduledStartTime: true,
          scheduledEndTime: true,
          messages: {
            orderBy: { seq: "desc" },
            take: 1,
            select: { seq: true },
          },
        },
      });
      const open = canCommunicate(c, new Date());
      if (!open.ok) {
        close(
          open.reason === "ENDED" ? CLOSE.ENDED : CLOSE.NOT_OPEN,
          open.message,
        );
        return null;
      }
      if (isClosed()) return null;
      connection.send({
        type: "ready",
        consultationId: session.consultationId,
        status: c.status,
        lastSeq: c.messages[0]?.seq ?? 0,
      });
      admitted = true;
      return connection;
    } finally {
      if (!admitted) this.hub.leave(connection);
    }
  }

  private async handle(
    connection: ChatConnection,
    request: SocketRequest,
    data: RawData,
    isBinary: boolean,
  ): Promise<void> {
    let raw: unknown;
    try {
      raw = isBinary ? undefined : JSON.parse(data.toString());
    } catch {
      raw = undefined;
    }
    const parsed = clientFrameSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const id = (raw as { clientMessageId?: unknown } | null | undefined)
        ?.clientMessageId;
      connection.send({
        type: "error",
        code: "INVALID_FRAME",
        message: [issue.path.join("."), issue.message]
          .filter(Boolean)
          .join(": "),
        ...(typeof id === "string" ? { clientMessageId: id.slice(0, 64) } : {}),
      });
      return;
    }

    const frame = parsed.data;
    const { userId, role, consultationId } = connection.session;
    if (frame.type === "ping") {
      connection.send({ type: "pong" });
      return;
    }
    if (frame.type === "typing") {
      const last = this.lastTyping.get(connection) ?? 0;
      // "Stopped typing" always goes through, or the other side is stuck.
      if (frame.isTyping && Date.now() - last < TYPING_INTERVAL_MS) return;
      this.lastTyping.set(connection, Date.now());
      await publishConsultationEvent(consultationId, {
        type: "typing",
        userId,
        isTyping: frame.isTyping,
      });
      return;
    }

    const { clientMessageId, body } = frame;
    try {
      const { message } = await this.service.sendMessage(
        consultationId,
        { userId, role },
        { clientMessageId, body },
        requestMeta(request),
      );
      connection.send({ type: "ack", clientMessageId, message });
    } catch (err) {
      const known = err instanceof AppError;
      if (!known) {
        logger.error({ err, consultationId }, "Could not store a chat message");
      }
      connection.send({
        type: "error",
        code: known ? err.errorCode : "INTERNAL_SERVER_ERROR",
        message: known
          ? err.message
          : "The message could not be sent. Please try again.",
        clientMessageId,
      });
    }
  }
}
