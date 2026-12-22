/**
 * Live consultation events (Phase 11): what the two parties' open chat
 * connections are told, on whichever API instance they are connected to.
 *
 * Events travel over Redis pub/sub, which stores nothing. They never carry
 * readable health data: a message body stays encrypted, and a shared file is
 * only named by its id. An event is a hint; the database is the record, and a
 * client that missed one catches up from the message history.
 */
import { ConsultationStatus, ConsultationType } from "@prisma/client";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { getRedisClient } from "../../config/redis.js";
import { getJobQueue } from "../../infrastructure/jobs/job-queue.js";

export interface MessageRecord {
  id: string;
  seq: number;
  senderId: string;
  clientMessageId: string;
  /** Ciphertext, as stored. */
  body: string;
  createdAt: string;
}

export type ConsultationEvent =
  | { type: "message"; message: MessageRecord }
  | { type: "typing"; userId: string; isTyping: boolean }
  | { type: "status"; status: ConsultationStatus }
  | { type: "attachment"; attachmentId: string; uploadedById: string };

/** The full channel name: Redis clients do not prefix channels consistently. */
export const CHANNEL_PREFIX = `${env.REDIS_KEY_PREFIX}consultation-events:`;
export const channelOf = (consultationId: string) =>
  `${CHANNEL_PREFIX}${consultationId}`;

type LocalDelivery = (consultationId: string, event: ConsultationEvent) => void;
const localDeliveries = new Set<LocalDelivery>();

/** Connections on this instance still hear events while Redis is down. */
export function onLocalDelivery(deliver: LocalDelivery): () => void {
  localDeliveries.add(deliver);
  return () => localDeliveries.delete(deliver);
}

/** Never throws: what the event reports has already happened. */
export async function publishConsultationEvent(
  consultationId: string,
  event: ConsultationEvent,
): Promise<void> {
  try {
    await getRedisClient().publish(
      channelOf(consultationId),
      JSON.stringify(event),
    );
  } catch (err) {
    logger.warn(
      { err, consultationId, event: event.type },
      "Could not publish a consultation event; delivering on this instance only",
    );
    for (const deliver of localDeliveries) deliver(consultationId, event);
  }
}

/**
 * Tells open connections a consultation is over and closes its call, so a
 * room token that has not expired yet can't be used to go back in. Call after
 * the status change is committed.
 */
export async function announceConsultationEnded(c: {
  id: string;
  status: ConsultationStatus;
  consultationType: ConsultationType;
}): Promise<void> {
  await publishConsultationEvent(c.id, { type: "status", status: c.status });
  if (c.consultationType === ConsultationType.CHAT) return;
  try {
    await getJobQueue().enqueue(
      "video.room.close",
      { consultationId: c.id },
      { jobId: `video-room-close.${c.id}` },
    );
  } catch (err) {
    // The room still closes by itself once both have left.
    logger.error(
      { err, consultationId: c.id },
      "Could not queue closing the call of an ended consultation",
    );
  }
}
