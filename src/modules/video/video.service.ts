/**
 * The call of a VIDEO or AUDIO consultation (Phase 11): room tokens for its
 * two parties, and what the video server reports back.
 */
import {
  AuditOutcome,
  ConsultationStatus,
  ConsultationType,
} from "@prisma/client";
import { WebhookReceiver, type WebhookEvent } from "livekit-server-sdk";
import { z } from "zod";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import {
  getVideoRooms,
  type VideoRooms,
} from "../../infrastructure/video/video-rooms.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  ConsultationNotOpenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import { announceStarted, startLocked } from "../consultations/auto-start.js";
import {
  canCommunicate,
  type OpenWindowInput,
} from "../consultations/open-window.js";
import {
  auditParty,
  requireParty,
  type RequestingUser,
} from "../consultations/party-access.js";

export interface RoomAccess {
  url: string;
  token: string;
  roomName: string;
  identity: string;
  allowVideo: boolean;
  expiresAt: Date;
}

const JOINED = "participant_joined";
const LEFT = new Set(["participant_left", "participant_connection_aborted"]);
const ROOM_EVENTS = new Set(["room_started", "room_finished"]);

export type WebhookOutcome = "recorded" | "duplicate" | "ignored";

const isUuid = (v: string | undefined): v is string =>
  z.string().uuid().safeParse(v).success;

/** Who is in the room now, given every join and leave seen for it. */
export function presentParticipants(
  events: Array<{
    type: string;
    participantId: string | null;
    participantSid: string | null;
  }>,
): Set<string> {
  // By connection, not by order: events can arrive out of order, and someone
  // who rejoins has a new connection.
  const gone = new Set(
    events.filter((e) => LEFT.has(e.type)).map((e) => e.participantSid),
  );
  return new Set(
    events
      .filter((e) => e.type === JOINED && !gone.has(e.participantSid))
      .map((e) => e.participantId)
      .filter((id): id is string => id !== null),
  );
}

export class VideoService {
  private readonly receiver = new WebhookReceiver(
    env.LIVEKIT_API_KEY,
    env.LIVEKIT_API_SECRET,
  );

  constructor(
    private readonly rooms: () => VideoRooms = getVideoRooms,
    private readonly clock: Clock = systemClock,
  ) {}

  async issueRoomToken(
    consultationId: string,
    user: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<RoomAccess> {
    const action = "CONSULTATION_CALL_ACCESS_GRANTED";
    const c = await requireParty(consultationId, user, action, meta);
    if (c.consultationType === ConsultationType.CHAT) {
      throw new ConsultationNotOpenError(
        "CHAT_ONLY",
        "This is a chat consultation; it has no call",
      );
    }
    this.assertOpen(c);

    try {
      await this.rooms().openRoom(consultationId);
    } catch (err) {
      logger.error({ err, consultationId }, "Could not open a call");
      throw new ServiceUnavailableError(
        "Video calls are temporarily unavailable. Please try again.",
      );
    }

    // It may have ended while the room was being opened, after its room was
    // closed for good: don't leave one behind.
    const current = await prisma.consultation.findUnique({
      where: { id: consultationId },
      select: {
        status: true,
        scheduledStartTime: true,
        scheduledEndTime: true,
      },
    });
    if (!current) throw new NotFoundError("Consultation", consultationId);
    try {
      this.assertOpen(current);
    } catch (err) {
      await this.closeRoom(consultationId).catch((closeErr: unknown) =>
        logger.error(
          { err: closeErr, consultationId },
          "Could not close the call of an ended consultation",
        ),
      );
      throw err;
    }

    const allowVideo = c.consultationType === ConsultationType.VIDEO;
    const { token, expiresAt } = await this.rooms().createToken({
      room: consultationId,
      identity: user.userId,
      allowVideo,
    });
    await auditParty(action, consultationId, user, meta, {
      outcome: AuditOutcome.SUCCESS,
      metadata: { party: c.party, expiresAt: expiresAt.toISOString() },
    });
    return {
      url: env.LIVEKIT_PUBLIC_URL,
      token,
      roomName: consultationId,
      identity: user.userId,
      allowVideo,
      expiresAt,
    };
  }

  /** Job `video.room.close`: safe to repeat. */
  async closeRoom(consultationId: string): Promise<void> {
    await this.rooms().closeRoom(consultationId);
  }

  /**
   * Checks and records a webhook. LiveKit signs a hash of the body with our
   * API secret. An event we have no use for is acknowledged, or it would be
   * sent again.
   */
  async processWebhook(
    raw: Buffer | undefined,
    authorization: string | undefined,
  ): Promise<WebhookOutcome> {
    let event: WebhookEvent;
    try {
      if (!raw || !authorization) throw new Error("missing body or signature");
      event = await this.receiver.receive(raw.toString("utf8"), authorization);
    } catch (err) {
      logger.warn({ err }, "Rejected a video webhook");
      throw new UnauthorizedError("The webhook signature is not valid");
    }
    return this.recordEvent(event);
  }

  private async recordEvent(event: WebhookEvent): Promise<WebhookOutcome> {
    const { event: type, room, participant } = event;
    const aboutParticipant = type === JOINED || LEFT.has(type);
    const consultationId = room?.name;
    if (
      !(aboutParticipant || ROOM_EVENTS.has(type)) ||
      !event.id ||
      !isUuid(consultationId)
    ) {
      return "ignored";
    }

    const now = this.clock.now();
    const reported = new Date(Number(event.createdAt) * 1000);
    // Never later than now, whatever the media server's clock says.
    const occurredAt =
      reported.getTime() > 0 && reported < now ? reported : now;

    const { outcome, started } = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // Both parties' joins queue here, so the second one sees the first.
        await tx.$queryRaw`SELECT id FROM consultations WHERE id = ${consultationId}::uuid FOR UPDATE`;
        const c = await tx.consultation.findUnique({
          where: { id: consultationId },
          select: {
            status: true,
            patientId: true,
            doctor: { select: { userId: true } },
          },
        });
        const parties = c ? [c.patientId, c.doctor.userId] : [];
        if (
          !c ||
          (aboutParticipant && !parties.includes(participant?.identity ?? ""))
        ) {
          return { outcome: "ignored" as const, started: false };
        }

        const { count } = await tx.consultationCallEvent.createMany({
          data: {
            consultationId,
            eventId: event.id,
            type,
            roomSid: room!.sid,
            participantId: aboutParticipant ? participant!.identity : null,
            participantSid: aboutParticipant ? participant!.sid : null,
            occurredAt,
          },
          skipDuplicates: true,
        });
        if (count === 0)
          return { outcome: "duplicate" as const, started: false };

        let started = false;
        if (type === JOINED && c.status === ConsultationStatus.SCHEDULED) {
          const present = presentParticipants(
            await tx.consultationCallEvent.findMany({
              where: { consultationId, roomSid: room!.sid },
              select: { type: true, participantId: true, participantSid: true },
            }),
          );
          if (parties.every((id) => present.has(id))) {
            started = await startLocked(tx, consultationId, occurredAt);
          }
        }
        return { outcome: "recorded" as const, started };
      }, TX_LIMITS),
    );

    if (started) await announceStarted(consultationId, "call");
    return outcome;
  }

  private assertOpen(c: OpenWindowInput): void {
    const check = canCommunicate(c, this.clock.now());
    if (!check.ok) {
      throw new ConsultationNotOpenError(check.reason, check.message);
    }
  }
}

export const videoService = new VideoService();
