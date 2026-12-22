/**
 * The chat connections of one API instance (Phase 11).
 *
 * The hub subscribes to a consultation's Redis channel while someone here is
 * connected to it, and passes its events on. It has a Redis connection of its
 * own: a subscribed one can't run other commands.
 */
import { Redis } from "ioredis";
import type { WebSocket } from "ws";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { chatConnectionsGauge } from "../../infrastructure/observability/metrics.js";
import { getAuthState } from "../../shared/security/auth-state.js";
import {
  CHANNEL_PREFIX,
  channelOf,
  onLocalDelivery,
  type ConsultationEvent,
} from "../consultations/consultation-events.js";
import { canCommunicate } from "../consultations/open-window.js";
import { TERMINAL_STATUSES } from "../consultations/state-machine.js";
import { toMessageDto } from "./chat.service.js";
import type { ChatTicket } from "./chat-tickets.js";
import { CLOSE, type ServerFrame } from "./chat.schemas.js";

export const HEARTBEAT_MS = 30_000;
/** Open sockets per user on one instance (tabs, devices). */
export const MAX_SOCKETS_PER_USER = 5;
/** A client that reads so slowly that this much is waiting gets cut off. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const OPEN = 1;

export class ChatConnection {
  /** Answered the last ping. */
  alive = true;

  constructor(
    private readonly socket: WebSocket,
    readonly session: ChatTicket,
  ) {
    socket.on("pong", () => {
      this.alive = true;
    });
  }

  send(frame: ServerFrame): void {
    this.sendRaw(JSON.stringify(frame));
  }

  sendRaw(data: string): void {
    if (this.socket.readyState !== OPEN) return;
    if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.socket.terminate();
      return;
    }
    this.socket.send(data);
  }

  close(code: number, reason: string): void {
    this.socket.close(code, reason);
  }

  ping(): void {
    if (this.socket.readyState === OPEN) this.socket.ping();
  }

  terminate(): void {
    this.socket.terminate();
  }
}

export class ChatHub {
  private readonly rooms = new Map<string, Set<ChatConnection>>();
  private readonly subscribed = new Set<string>();
  /** Per channel, so a subscribe and an unsubscribe can't cross. */
  private readonly pending = new Map<string, Promise<void>>();
  private subscriber: Redis | null = null;
  private readonly timer: NodeJS.Timeout;
  private readonly stopLocalDelivery: () => void;
  private checking = false;

  constructor(
    heartbeatMs = HEARTBEAT_MS,
    private readonly redisUrl = env.REDIS_URL,
  ) {
    this.timer = setInterval(() => void this.checkConnections(), heartbeatMs);
    this.timer.unref();
    this.stopLocalDelivery = onLocalDelivery((id, event) =>
      this.deliver(id, event),
    );
  }

  /** Resolves once events for the consultation reach this connection. */
  async join(conn: ChatConnection): Promise<void> {
    const id = conn.session.consultationId;
    const room = this.rooms.get(id) ?? new Set();
    room.add(conn);
    this.rooms.set(id, room);
    chatConnectionsGauge.inc();
    await this.syncSubscription(id);
  }

  leave(conn: ChatConnection): void {
    const id = conn.session.consultationId;
    const room = this.rooms.get(id);
    if (!room?.delete(conn)) return;
    chatConnectionsGauge.dec();
    if (room.size > 0) return;
    this.rooms.delete(id);
    this.syncSubscription(id).catch((err: unknown) =>
      logger.warn({ err, consultationId: id }, "Could not unsubscribe"),
    );
  }

  countFor(userId: string): number {
    return this.connections().filter((c) => c.session.userId === userId).length;
  }

  deliver(consultationId: string, event: ConsultationEvent): void {
    const room = this.rooms.get(consultationId);
    if (!room) return;
    const frame: ServerFrame =
      event.type === "message"
        ? { type: "message", message: toMessageDto(event.message) }
        : event;
    const data = JSON.stringify(frame);
    for (const conn of [...room]) {
      if (event.type === "typing" && event.userId === conn.session.userId) {
        continue;
      }
      conn.sendRaw(data);
      if (event.type === "status" && TERMINAL_STATUSES.has(event.status)) {
        conn.close(CLOSE.ENDED, "The consultation has ended");
      }
    }
  }

  /**
   * Every 30 s: drops connections that stopped answering, and those whose
   * session was revoked or whose consultation is no longer open. (The last is
   * normally announced; this covers an announcement that was lost.)
   */
  async checkConnections(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      const live: ChatConnection[] = [];
      for (const conn of this.connections()) {
        if (!conn.alive) {
          conn.terminate();
          continue;
        }
        conn.alive = false;
        conn.ping();
        live.push(conn);
      }
      if (live.length === 0) return;

      const userIds = [...new Set(live.map((c) => c.session.userId))];
      const states = new Map(
        await Promise.all(
          userIds.map(async (id) => [id, await getAuthState(id)] as const),
        ),
      );
      const ids = [...new Set(live.map((c) => c.session.consultationId))];
      const consultations = new Map(
        (
          await prisma.consultation.findMany({
            where: { id: { in: ids } },
            select: {
              id: true,
              status: true,
              scheduledStartTime: true,
              scheduledEndTime: true,
            },
          })
        ).map((c) => [c.id, c]),
      );

      const now = new Date();
      for (const conn of live) {
        const { userId, tokenVersion, consultationId } = conn.session;
        const state = states.get(userId);
        const c = consultations.get(consultationId);
        const open = c && canCommunicate(c, now);
        if (!state?.isActive || state.tokenVersion !== tokenVersion) {
          conn.close(CLOSE.UNAUTHORIZED, "The session is no longer valid");
        } else if (!open?.ok) {
          const ended = !open || open.reason === "ENDED";
          conn.close(
            ended ? CLOSE.ENDED : CLOSE.NOT_OPEN,
            open?.message ?? "The consultation has ended",
          );
        }
      }
    } catch (err) {
      logger.error({ err }, "Checking chat connections failed");
    } finally {
      this.checking = false;
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.stopLocalDelivery();
    for (const conn of this.connections()) this.leave(conn);
    await Promise.allSettled(this.pending.values());
    this.subscriber?.disconnect();
    this.subscriber = null;
  }

  private connections(): ChatConnection[] {
    return [...this.rooms.values()].flatMap((room) => [...room]);
  }

  /** Makes the subscription match whether anyone here needs it. */
  private syncSubscription(id: string): Promise<void> {
    const run = (this.pending.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const wanted = this.rooms.has(id);
        if (wanted === this.subscribed.has(id)) return;
        if (wanted) {
          await this.connection().subscribe(channelOf(id));
          this.subscribed.add(id);
        } else {
          this.subscribed.delete(id);
          await this.connection().unsubscribe(channelOf(id));
        }
      });
    this.pending.set(id, run);
    const forget = () => {
      if (this.pending.get(id) === run) this.pending.delete(id);
    };
    run.then(forget, forget);
    return run;
  }

  private connection(): Redis {
    if (this.subscriber) return this.subscriber;
    // No keyPrefix: channel names are written out in full.
    const redis = new Redis(this.redisUrl, {
      maxRetriesPerRequest: 3,
      autoResubscribe: false,
      retryStrategy: (times) => Math.min(times * 100, 3000),
    });
    redis.on("error", (err) =>
      logger.error({ error: err.message }, "Chat subscriber Redis error"),
    );
    redis.on("message", (channel: string, payload: string) => {
      try {
        this.deliver(
          channel.slice(CHANNEL_PREFIX.length),
          JSON.parse(payload) as ConsultationEvent,
        );
      } catch (err) {
        logger.error({ err }, "Could not deliver a consultation event");
      }
    });
    let connectedBefore = false;
    redis.on("ready", () => {
      if (connectedBefore) void this.resubscribe(redis);
      connectedBefore = true;
    });
    this.subscriber = redis;
    return redis;
  }

  /** After a lost Redis connection: events were missed, so say so. */
  private async resubscribe(redis: Redis): Promise<void> {
    const ids = [...this.rooms.keys()];
    if (ids.length === 0) {
      this.subscribed.clear();
      return;
    }
    try {
      await redis.subscribe(...ids.map(channelOf));
      for (const id of ids) this.subscribed.add(id);
      for (const conn of this.connections()) conn.send({ type: "resync" });
    } catch (err) {
      logger.error({ err }, "Could not resubscribe; closing chat connections");
      for (const conn of this.connections()) {
        conn.close(CLOSE.TRY_AGAIN, "Please reconnect");
      }
    }
  }
}
