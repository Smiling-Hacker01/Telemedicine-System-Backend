/**
 * Video and audio calls on LiveKit (Phase 11).
 *
 * The media server runs with `room.auto_create: false`, so a call exists only
 * while the API says so: it opens the room when it hands out a token, and
 * deletes it when the consultation ends. A token on its own opens nothing.
 */
import {
  AccessToken,
  RoomServiceClient,
  TrackSource,
} from "livekit-server-sdk";
import { env } from "../../config/environment.js";

/** Empty rooms close after this long; the parties can still drop out and rejoin. */
export const ROOM_EMPTY_TIMEOUT_SEC = 10 * 60;
export const ROOM_TOKEN_TTL_SEC = 2 * 60 * 60;
const REQUEST_TIMEOUT_SEC = 5;

export interface RoomTokenRequest {
  room: string;
  identity: string;
  /** Audio consultations may only publish a microphone. */
  allowVideo: boolean;
}

export interface VideoRooms {
  /** Opens the room, or keeps the one that is open. */
  openRoom(name: string): Promise<void>;
  /** Disconnects everyone and deletes the room. A missing room is fine. */
  closeRoom(name: string): Promise<void>;
  createToken(
    request: RoomTokenRequest,
  ): Promise<{ token: string; expiresAt: Date }>;
}

export interface LiveKitSettings {
  url: string;
  apiKey: string;
  apiSecret: string;
}

export class LiveKitVideoRooms implements VideoRooms {
  private readonly client: RoomServiceClient;

  constructor(private readonly settings: LiveKitSettings) {
    this.client = new RoomServiceClient(
      settings.url,
      settings.apiKey,
      settings.apiSecret,
      { requestTimeout: REQUEST_TIMEOUT_SEC },
    );
  }

  async openRoom(name: string): Promise<void> {
    await this.client.createRoom({
      name,
      emptyTimeout: ROOM_EMPTY_TIMEOUT_SEC,
      departureTimeout: ROOM_EMPTY_TIMEOUT_SEC,
    });
  }

  async closeRoom(name: string): Promise<void> {
    try {
      await this.client.deleteRoom(name);
    } catch (err) {
      if ((err as { code?: unknown }).code === "not_found") return;
      throw err;
    }
  }

  async createToken(request: RoomTokenRequest) {
    const token = new AccessToken(
      this.settings.apiKey,
      this.settings.apiSecret,
      { identity: request.identity, ttl: ROOM_TOKEN_TTL_SEC },
    );
    token.addGrant({
      roomJoin: true,
      room: request.room,
      canPublish: true,
      canPublishSources: request.allowVideo
        ? [
            TrackSource.CAMERA,
            TrackSource.MICROPHONE,
            TrackSource.SCREEN_SHARE,
            TrackSource.SCREEN_SHARE_AUDIO,
          ]
        : [TrackSource.MICROPHONE],
      canSubscribe: true,
      // Messages go through the chat, where they are encrypted and kept.
      canPublishData: false,
      canUpdateOwnMetadata: false,
    });
    const expiresAt = new Date(Date.now() + ROOM_TOKEN_TTL_SEC * 1000);
    return { token: await token.toJwt(), expiresAt };
  }
}

let shared: VideoRooms | null = null;

export function getVideoRooms(): VideoRooms {
  shared ??= new LiveKitVideoRooms({
    url: env.LIVEKIT_URL,
    apiKey: env.LIVEKIT_API_KEY,
    apiSecret: env.LIVEKIT_API_SECRET,
  });
  return shared;
}
