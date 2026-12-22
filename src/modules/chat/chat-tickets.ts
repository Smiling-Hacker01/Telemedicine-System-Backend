/**
 * Chat tickets (Phase 11). A browser can't send an Authorization header when
 * it opens a WebSocket, and an access token does not belong in a URL. So the
 * client first asks for a ticket with its access token, and opens the socket
 * with that: it works once, for one consultation, within 30 seconds. Only its
 * hash is stored.
 */
import { UserRole } from "@prisma/client";
import { z } from "zod";
import { getRedisClient } from "../../config/redis.js";
import {
  generateOpaqueToken,
  sha256Hex,
} from "../../shared/security/tokens.js";

export const TICKET_TTL_SEC = 30;

const ticketSchema = z.object({
  userId: z.string(),
  role: z.nativeEnum(UserRole),
  consultationId: z.string(),
  /** Of the session that asked: logging out everywhere revokes the ticket. */
  tokenVersion: z.number(),
});
export type ChatTicket = z.infer<typeof ticketSchema>;

const key = (hash: string) => `chat:ticket:${hash}`;

export async function issueTicket(
  ticket: ChatTicket,
  ttlSec = TICKET_TTL_SEC,
): Promise<{ ticket: string; expiresAt: Date }> {
  const { token, tokenHash } = generateOpaqueToken();
  await getRedisClient().set(
    key(tokenHash),
    JSON.stringify(ticket),
    "EX",
    ttlSec,
  );
  return { ticket: token, expiresAt: new Date(Date.now() + ttlSec * 1000) };
}

/** Uses the ticket up. Null when it is unknown, used or expired. */
export async function redeemTicket(
  ticket: unknown,
): Promise<ChatTicket | null> {
  if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
    return null;
  }
  const stored = await getRedisClient().getdel(key(sha256Hex(ticket)));
  return stored ? ticketSchema.parse(JSON.parse(stored)) : null;
}
