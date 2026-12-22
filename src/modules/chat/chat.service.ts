/**
 * Consultation chat (Phase 11). Messages are stored encrypted and numbered
 * per consultation; the socket (chat.gateway) and the REST endpoints both go
 * through this service, so they follow the same rules.
 */
import {
  ConsultationStatus,
  ConsultationType,
  type ConsultationMessage,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { chatMessagesCounter } from "../../infrastructure/observability/metrics.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  ConflictError,
  ConsultationNotOpenError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { decryptData, encryptData } from "../../shared/security/crypto.js";
import { hitWindow } from "../../shared/security/rate-window.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import { announceStarted, startLocked } from "../consultations/auto-start.js";
import {
  publishConsultationEvent,
  type MessageRecord,
} from "../consultations/consultation-events.js";
import { canCommunicate } from "../consultations/open-window.js";
import {
  auditParty,
  requireParty,
  type RequestingUser,
} from "../consultations/party-access.js";
import { issueTicket } from "./chat-tickets.js";
import type {
  MessageDto,
  MessageHistoryQuery,
  SendMessageInput,
} from "./chat.schemas.js";

/** Per user, over all their consultations and connections. */
export const MESSAGES_PER_MINUTE = 60;

/** Decrypts a stored message; one that fails its check is withheld (null). */
export function toMessageDto(
  m: Omit<MessageRecord, "createdAt"> & { createdAt: Date | string },
): MessageDto {
  let body: string | null;
  try {
    body = decryptData(m.body);
  } catch {
    logger.error(
      { messageId: m.id },
      "Chat message failed decryption and was withheld",
    );
    body = null;
  }
  return {
    id: m.id,
    seq: m.seq,
    senderId: m.senderId,
    clientMessageId: m.clientMessageId,
    body,
    createdAt:
      m.createdAt instanceof Date ? m.createdAt.toISOString() : m.createdAt,
  };
}

const toRecord = (m: ConsultationMessage): MessageRecord => ({
  id: m.id,
  seq: m.seq,
  senderId: m.senderId,
  clientMessageId: m.clientMessageId,
  body: m.body,
  createdAt: m.createdAt.toISOString(),
});

export class ChatService {
  constructor(private readonly clock: Clock = systemClock) {}

  async createTicket(
    consultationId: string,
    user: RequestingUser & { tokenVersion: number },
    meta: RequestMeta = {},
  ): Promise<{ ticket: string; expiresAt: Date }> {
    const action = "CONSULTATION_CHAT_OPENED";
    const c = await requireParty(consultationId, user, action, meta);
    const open = canCommunicate(c, this.clock.now());
    if (!open.ok) throw new ConsultationNotOpenError(open.reason, open.message);

    let issued;
    try {
      issued = await issueTicket({
        userId: user.userId,
        role: user.role,
        consultationId,
        tokenVersion: user.tokenVersion,
      });
    } catch (err) {
      logger.error({ err, consultationId }, "Could not store a chat ticket");
      throw new ServiceUnavailableError(
        "Live chat is temporarily unavailable. Please try again.",
      );
    }
    await auditParty(action, consultationId, user, meta, {
      metadata: { party: c.party },
    });
    return issued;
  }

  /**
   * Stores a message and tells everyone connected. Sending the same
   * `clientMessageId` again returns the stored message (`created: false`).
   */
  async sendMessage(
    consultationId: string,
    user: RequestingUser,
    input: SendMessageInput,
    meta: RequestMeta = {},
  ): Promise<{ message: MessageDto; created: boolean }> {
    await requireParty(consultationId, user, "CONSULTATION_MESSAGE_SENT", meta);
    await this.assertRate(user.userId);

    const { stored, created, started } = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // The row lock numbers messages without gaps, and settles whether the
        // consultation was still open when this one was stored.
        await tx.$queryRaw`SELECT id FROM consultations WHERE id = ${consultationId}::uuid FOR UPDATE`;
        const existing = await tx.consultationMessage.findUnique({
          where: {
            consultationId_senderId_clientMessageId: {
              consultationId,
              senderId: user.userId,
              clientMessageId: input.clientMessageId,
            },
          },
        });
        if (existing) {
          return { stored: existing, created: false, started: false };
        }

        const c = await tx.consultation.findUniqueOrThrow({
          where: { id: consultationId },
          select: {
            status: true,
            consultationType: true,
            scheduledStartTime: true,
            scheduledEndTime: true,
          },
        });
        const now = this.clock.now();
        const open = canCommunicate(c, now);
        if (!open.ok) {
          throw new ConsultationNotOpenError(open.reason, open.message);
        }

        const last = await tx.consultationMessage.findFirst({
          where: { consultationId },
          orderBy: { seq: "desc" },
          select: { seq: true },
        });
        const message = await tx.consultationMessage.create({
          data: {
            consultationId,
            seq: (last?.seq ?? 0) + 1,
            senderId: user.userId,
            clientMessageId: input.clientMessageId,
            body: encryptData(input.body),
            createdAt: now,
          },
        });

        // A chat consultation starts once both have written.
        const mayStart =
          c.consultationType === ConsultationType.CHAT &&
          c.status === ConsultationStatus.SCHEDULED;
        const answered =
          mayStart &&
          (await tx.consultationMessage.findFirst({
            where: { consultationId, senderId: { not: user.userId } },
            select: { id: true },
          })) !== null;
        return {
          stored: message,
          created: true,
          started: answered && (await startLocked(tx, consultationId, now)),
        };
      }, TX_LIMITS),
    );

    const message = toMessageDto(stored);
    if (!created) {
      if (message.body !== null && message.body !== input.body) {
        throw new ConflictError(
          "This clientMessageId was already used for a different message",
        );
      }
      return { message, created };
    }
    chatMessagesCounter.inc();
    await publishConsultationEvent(consultationId, {
      type: "message",
      message: toRecord(stored),
    });
    if (started) await announceStarted(consultationId, "chat");
    return { message, created };
  }

  /**
   * A page of messages, oldest first: the newest ones, those before a `seq`
   * (paging back), or those after it (catching up). Readable by the parties
   * at any time, also after the consultation.
   */
  async getMessages(
    consultationId: string,
    user: RequestingUser,
    query: MessageHistoryQuery,
    meta: RequestMeta = {},
  ): Promise<{ messages: MessageDto[]; hasMore: boolean }> {
    const action = "CONSULTATION_MESSAGES_VIEWED";
    const c = await requireParty(consultationId, user, action, meta);
    const forward = query.after !== undefined;
    const rows = await prisma.consultationMessage.findMany({
      where: {
        consultationId,
        seq: { gt: query.after, lt: query.before },
      },
      orderBy: { seq: forward ? "asc" : "desc" },
      take: query.limit + 1,
    });
    const hasMore = rows.length > query.limit;
    const page = rows.slice(0, query.limit);
    if (!forward) page.reverse();

    await auditParty(action, consultationId, user, meta, {
      metadata: { party: c.party, count: page.length },
    });
    return { messages: page.map(toMessageDto), hasMore };
  }

  private async assertRate(userId: string): Promise<void> {
    let hit;
    try {
      hit = await hitWindow(`chat:rate:${userId}`, MESSAGES_PER_MINUTE, 60);
    } catch (err) {
      logger.error({ err }, "Could not check the chat rate limit");
      throw new ServiceUnavailableError(
        "Chat is temporarily unavailable. Please try again.",
      );
    }
    if (!hit.allowed) {
      throw new TooManyRequestsError(
        `You are sending messages too fast. Try again in ${hit.retryAfterSec} seconds.`,
      );
    }
  }
}

export const chatService = new ChatService();
