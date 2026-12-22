import { z } from "zod";
import type { ConsultationStatus } from "@prisma/client";
import { dateTime } from "../../shared/http/response-schemas.js";
import { text } from "../../shared/validation/schemas.js";

export const MAX_MESSAGE_LENGTH = 4000;

/** Chosen by the client (a UUID, say) so a resend can't post twice. */
const clientMessageId = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{8,64}$/,
    "clientMessageId must be 8-64 letters, digits, - or _",
  );

export const sendMessageSchema = z
  .object({ clientMessageId, body: text(1, MAX_MESSAGE_LENGTH) })
  .strict();

const seqCursor = (min: number) =>
  z.coerce.number().int().min(min).max(2_147_483_647).optional();

export const messageHistoryQuerySchema = z
  .object({
    /** Only messages older than this `seq` (paging back). */
    before: seqCursor(1),
    /** Only messages newer than this `seq` (catching up). */
    after: seqCursor(0),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .refine((q) => q.before === undefined || q.after === undefined, {
    message: "Use either before or after, not both",
    path: ["before"],
  });

/** What a client may send over the socket. */
export const clientFrameSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("message"),
      clientMessageId,
      body: text(1, MAX_MESSAGE_LENGTH),
    })
    .strict(),
  z.object({ type: z.literal("typing"), isTyping: z.boolean() }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
]);

export const messageSchema = z.object({
  id: z.string(),
  /** 1, 2, 3, ... within the consultation: a gap means a message was missed. */
  seq: z.number().int(),
  senderId: z.string(),
  clientMessageId: z.string(),
  /** Null when the stored text failed its integrity check. */
  body: z.string().nullable(),
  createdAt: dateTime,
});

export const chatTicketSchema = z.object({
  ticket: z.string(),
  /** The socket path to open, ticket included. */
  path: z.string(),
  expiresAt: dateTime,
});

export type SendMessageInput = z.infer<typeof sendMessageSchema>;
export type MessageHistoryQuery = z.infer<typeof messageHistoryQuerySchema>;
export type MessageDto = z.output<typeof messageSchema>;

/** What the server sends over the socket. */
export type ServerFrame =
  | {
      type: "ready";
      consultationId: string;
      status: ConsultationStatus;
      /** The newest message; fetch the history if yours is older. */
      lastSeq: number;
    }
  | { type: "message"; message: MessageDto }
  | { type: "ack"; clientMessageId: string; message: MessageDto }
  | { type: "typing"; userId: string; isTyping: boolean }
  | { type: "status"; status: ConsultationStatus }
  | { type: "attachment"; attachmentId: string; uploadedById: string }
  /** Events may have been missed: fetch the history after your last `seq`. */
  | { type: "resync" }
  | { type: "pong" }
  | {
      type: "error";
      code: string;
      message: string;
      clientMessageId?: string;
    };

/** Why the server closed a socket. */
export const CLOSE = {
  GOING_AWAY: 1001,
  INTERNAL: 1011,
  TRY_AGAIN: 1013,
  /** The ticket is unknown, used or expired, or the session was revoked. */
  UNAUTHORIZED: 4401,
  /** The consultation is not open (yet, or its booked time has passed). */
  NOT_OPEN: 4409,
  /** The consultation is over. */
  ENDED: 4410,
  /** Too many sockets or frames. */
  TOO_MANY: 4429,
} as const;
