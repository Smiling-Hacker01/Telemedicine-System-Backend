import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import { env } from "../../src/config/environment.js";

export const livekit = () =>
  new RoomServiceClient(
    env.LIVEKIT_URL,
    env.LIVEKIT_API_KEY,
    env.LIVEKIT_API_SECRET,
  );

/** Asks the media server itself whether a client may join with this token. */
export async function validateRoomToken(token: string): Promise<number> {
  const res = await fetch(
    `${env.LIVEKIT_URL}/rtc/validate?access_token=${token}`,
  );
  await res.text();
  return res.status;
}

/** The Authorization header LiveKit sends: a JWT over the body's hash. */
export async function signLiveKitWebhook(
  body: string,
  secret = env.LIVEKIT_API_SECRET,
): Promise<string> {
  const token = new AccessToken(env.LIVEKIT_API_KEY, secret, { ttl: 300 });
  token.sha256 = crypto.createHash("sha256").update(body).digest("base64");
  return token.toJwt();
}

export interface CallEvent {
  event: string;
  room: string;
  roomSid?: string;
  identity?: string;
  sid?: string;
  id?: string;
  /** Unix seconds. */
  createdAt?: number;
}

export function callEventBody(e: CallEvent): string {
  return JSON.stringify({
    event: e.event,
    id: e.id ?? `EV_${crypto.randomBytes(8).toString("hex")}`,
    createdAt: String(e.createdAt ?? Math.floor(Date.now() / 1000)),
    room: { sid: e.roomSid ?? `RM_${e.room.slice(0, 8)}`, name: e.room },
    ...(e.identity
      ? { participant: { sid: e.sid ?? "PA_1", identity: e.identity } }
      : {}),
  });
}

/** Posts a signed event the way LiveKit does. */
export async function sendCallEvent(app: FastifyInstance, e: CallEvent) {
  const payload = callEventBody(e);
  return app.inject({
    method: "POST",
    url: "/api/v1/webhooks/livekit",
    headers: {
      "content-type": "application/webhook+json",
      authorization: await signLiveKitWebhook(payload),
    },
    payload,
  });
}
