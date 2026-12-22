/**
 * Calls (Phase 11) against a real LiveKit server: room tokens, the webhook,
 * the automatic start, and closing the room when a consultation ends.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import {
  ConsultationStatus,
  ConsultationType,
  type Consultation,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { env } from "../../src/config/environment.js";
import { peekJobQueue } from "../../src/infrastructure/jobs/job-queue.js";
import {
  LiveKitVideoRooms,
  type VideoRooms,
} from "../../src/infrastructure/video/video-rooms.js";
import {
  VideoService,
  videoService,
} from "../../src/modules/video/video.service.js";
import {
  authHeader,
  buildTestApp,
  minutesFromNow,
  RecordingJobQueue,
  TestData,
  type CreatedDoctor,
} from "../helpers/index.js";
import {
  callEventBody,
  livekit,
  sendCallEvent,
  signLiveKitWebhook,
  validateRoomToken,
} from "../helpers/livekit.js";

const S = ConsultationStatus;

describe("Consultation calls (Phase 11)", () => {
  let app: FastifyInstance;
  const data = new TestData();
  const booked: string[] = [];
  let patient: User;
  let doctor: CreatedDoctor;

  beforeAll(async () => {
    app = await buildTestApp();
    patient = await data.createPatient();
    doctor = await data.createDoctor();
  });
  afterAll(async () => {
    await Promise.all(booked.map((id) => videoService.closeRoom(id)));
    await data.cleanup();
    await app.close();
  });

  const book = async (
    opts: {
      status?: ConsultationStatus;
      type?: ConsultationType;
      startsInMinutes?: number;
    } = {},
  ): Promise<Consultation> => {
    const { consultation } = await data.createBooking({
      patientId: patient.id,
      doctor: doctor.doctor,
      slot: await data.createSlot({
        doctorId: doctor.doctor.id,
        // A little apart: one doctor's slots can't start at the same moment.
        startsInMinutes: (opts.startsInMinutes ?? 5) + booked.length * 0.001,
        durationMinutes: 30,
      }),
      status: opts.status ?? S.SCHEDULED,
      consultationType: opts.type,
      paymentStatus: "SUCCESS",
    });
    booked.push(consultation.id);
    return consultation;
  };
  const token = (id: string, user: User) =>
    app.inject({
      method: "POST",
      url: `/api/v1/consultations/${id}/room-token`,
      headers: authHeader(user),
    });
  const stored = (id: string) =>
    prisma.consultation.findUniqueOrThrow({ where: { id } });
  const setStatus = (id: string, status: string) =>
    app.inject({
      method: "PATCH",
      url: `/api/v1/consultations/${id}/status`,
      headers: authHeader(doctor.user),
      payload: { status },
    });

  describe("room tokens", () => {
    it("both parties get one that the media server accepts", async () => {
      const c = await book();
      for (const user of [patient, doctor.user]) {
        const res = await token(c.id, user);
        expect(res.statusCode).toBe(200);
        expect(res.headers["cache-control"]).toBe("no-store");
        const { room } = res.json().data;
        expect(room).toMatchObject({
          url: env.LIVEKIT_PUBLIC_URL,
          roomName: c.id,
          identity: user.id,
          allowVideo: true,
        });
        expect(await validateRoomToken(room.token)).toBe(200);

        const claims = jwt.decode(room.token) as jwt.JwtPayload;
        expect(claims.sub).toBe(user.id);
        expect(claims.video).toMatchObject({
          room: c.id,
          roomJoin: true,
          canPublishData: false,
        });
        expect(claims.video.roomAdmin).toBeUndefined();
        expect(claims.video.roomCreate).toBeUndefined();
        // Two hours, as `expiresAt` says.
        const expiry = claims.exp! * 1000;
        expect(expiry - Date.now()).toBeGreaterThan(119 * 60_000);
        expect(expiry - Date.now()).toBeLessThan(121 * 60_000);
        expect(Math.abs(Date.parse(room.expiresAt) - expiry)).toBeLessThan(
          2000,
        );
      }
      expect(
        await prisma.auditLog.count({
          where: {
            resourceId: c.id,
            action: "CONSULTATION_CALL_ACCESS_GRANTED",
            outcome: "SUCCESS",
          },
        }),
      ).toBe(2);
    });

    it("an audio consultation only allows a microphone", async () => {
      const c = await book({ type: ConsultationType.AUDIO });
      const { room } = (await token(c.id, patient)).json().data;
      expect(room.allowVideo).toBe(false);
      const { video } = jwt.decode(room.token) as jwt.JwtPayload;
      expect(video.canPublishSources).toEqual(["microphone"]);
    });

    it("403 for strangers, other doctors and administrators: audited, and no room opened", async () => {
      const c = await book();
      const others = [
        await data.createPatient(),
        (await data.createDoctor()).user,
        await data.createAdmin(),
      ];
      for (const user of others) {
        expect((await token(c.id, user)).statusCode).toBe(403);
      }
      expect(
        await prisma.auditLog.count({
          where: { resourceId: c.id, outcome: "FAILURE" },
        }),
      ).toBe(3);
      expect(await livekit().listRooms([c.id])).toEqual([]);

      const anonymous = await app.inject({
        method: "POST",
        url: `/api/v1/consultations/${c.id}/room-token`,
      });
      expect(anonymous.statusCode).toBe(401);
      expect((await token(randomUUID(), patient)).statusCode).toBe(404);
    });

    it.each([
      [S.CANCELLED, 5, "ENDED"],
      [S.COMPLETED, 5, "ENDED"],
      [S.NO_SHOW, 5, "ENDED"],
      [S.PENDING_PAYMENT, 5, "NOT_CONFIRMED"],
      [S.SCHEDULED, 12, "TOO_EARLY"],
      [S.SCHEDULED, -120, "TOO_LATE"],
    ])("409 while %s, starting in %i min: %s", async (status, mins, reason) => {
      const c = await book({ status, startsInMinutes: mins });
      const res = await token(c.id, patient);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        errorCode: "CONSULTATION_NOT_OPEN",
        errors: { reason },
      });
    });

    it("a chat consultation has no call", async () => {
      const c = await book({ type: ConsultationType.CHAT });
      expect((await token(c.id, patient)).json()).toMatchObject({
        status: 409,
        errors: { reason: "CHAT_ONLY" },
      });
    });

    it("503 when the media server is unreachable", async () => {
      const c = await book();
      const down = new VideoService(
        () =>
          new LiveKitVideoRooms({
            url: "http://127.0.0.1:9",
            apiKey: env.LIVEKIT_API_KEY,
            apiSecret: env.LIVEKIT_API_SECRET,
          }),
      );
      await expect(
        down.issueRoomToken(c.id, { userId: patient.id, role: patient.role }),
      ).rejects.toMatchObject({ statusCode: 503 });
    });

    it("cancelled while the room was being opened: no token, no room left", async () => {
      const c = await book();
      const real = new LiveKitVideoRooms({
        url: env.LIVEKIT_URL,
        apiKey: env.LIVEKIT_API_KEY,
        apiSecret: env.LIVEKIT_API_SECRET,
      });
      const racing: VideoRooms = {
        openRoom: async (name) => {
          await prisma.consultation.update({
            where: { id: c.id },
            data: { status: S.CANCELLED, activeSlotId: null },
          });
          await real.openRoom(name);
        },
        closeRoom: (name) => real.closeRoom(name),
        createToken: (r) => real.createToken(r),
      };
      await expect(
        new VideoService(() => racing).issueRoomToken(c.id, {
          userId: patient.id,
          role: patient.role,
        }),
      ).rejects.toMatchObject({ errorCode: "CONSULTATION_NOT_OPEN" });
      expect(await livekit().listRooms([c.id])).toEqual([]);
    });
  });

  describe("the end of a consultation closes its call", () => {
    const closeJobs = (id: string) =>
      (peekJobQueue() as RecordingJobQueue).jobs.filter(
        (j) =>
          j.name === "video.room.close" &&
          (j.payload as { consultationId: string }).consultationId === id,
      );

    it("after it, a token that has not expired can't open the room again", async () => {
      const c = await book({ status: S.IN_PROGRESS });
      const { room } = (await token(c.id, patient)).json().data;
      expect(await validateRoomToken(room.token)).toBe(200);
      expect(closeJobs(c.id)).toHaveLength(0);

      expect((await setStatus(c.id, "COMPLETED")).statusCode).toBe(200);
      expect(closeJobs(c.id)).toHaveLength(1);

      await videoService.closeRoom(c.id);
      await videoService.closeRoom(c.id); // a retried job
      expect(await livekit().listRooms([c.id])).toEqual([]);
      expect(await validateRoomToken(room.token)).toBe(404);
      expect((await token(c.id, patient)).statusCode).toBe(409);
    });

    it("cancelling and a no-show do it too; a chat consultation has no room", async () => {
      const cancelled = await book();
      const cancel = await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${cancelled.id}/cancel`,
        headers: authHeader(patient),
        payload: { cancellationReason: "Feeling better" },
      });
      expect(cancel.statusCode).toBe(200);
      expect(closeJobs(cancelled.id)).toHaveLength(1);

      const noShow = await book();
      expect((await setStatus(noShow.id, "NO_SHOW")).statusCode).toBe(200);
      expect(closeJobs(noShow.id)).toHaveLength(1);

      const chat = await book({
        type: ConsultationType.CHAT,
        status: S.IN_PROGRESS,
      });
      expect((await setStatus(chat.id, "COMPLETED")).statusCode).toBe(200);
      expect(closeJobs(chat.id)).toHaveLength(0);
    });
  });

  describe("webhook", () => {
    const joined = (
      c: Consultation,
      user: User,
      sid: string,
      over: { id?: string; roomSid?: string; createdAt?: number } = {},
    ) =>
      sendCallEvent(app, {
        event: "participant_joined",
        room: c.id,
        identity: user.id,
        sid,
        ...over,
      });
    const starts = (id: string) =>
      prisma.auditLog.findMany({
        where: { resourceId: id, action: "CONSULTATION_STATUS_IN_PROGRESS" },
      });

    it("starts the consultation once both are in, not before", async () => {
      const c = await book();
      expect((await joined(c, doctor.user, "PA_d1")).json()).toEqual({
        received: true,
        status: "recorded",
      });
      expect((await stored(c.id)).status).toBe(S.SCHEDULED);

      // The doctor drops out before the patient arrives: still not both.
      await sendCallEvent(app, {
        event: "participant_left",
        room: c.id,
        identity: doctor.user.id,
        sid: "PA_d1",
      });
      await joined(c, patient, "PA_p1");
      expect((await stored(c.id)).status).toBe(S.SCHEDULED);

      await joined(c, doctor.user, "PA_d2");
      const started = await stored(c.id);
      expect(started.status).toBe(S.IN_PROGRESS);
      expect(started.actualStartTime).not.toBeNull();
      expect(await starts(c.id)).toMatchObject([
        { actorRole: "SYSTEM", metadata: { via: "call" } },
      ]);
      expect(
        await prisma.consultationCallEvent.count({
          where: { consultationId: c.id },
        }),
      ).toBe(4);
    });

    it("both joining at the same moment starts it exactly once", async () => {
      for (let i = 0; i < 5; i++) {
        const c = await book();
        await Promise.all([
          joined(c, doctor.user, "PA_d"),
          joined(c, patient, "PA_p"),
        ]);
        expect((await stored(c.id)).status).toBe(S.IN_PROGRESS);
        expect(await starts(c.id)).toHaveLength(1);
      }
    });

    it("a redelivered event is stored once", async () => {
      const c = await book();
      const id = `EV_${c.id.slice(0, 8)}`;
      const replies = await Promise.all(
        [1, 2, 3].map(() => joined(c, doctor.user, "PA_d", { id })),
      );
      expect(replies.map((r) => r.json().status).sort()).toEqual([
        "duplicate",
        "duplicate",
        "recorded",
      ]);
    });

    it("someone last seen in an earlier room of this booking does not count", async () => {
      const c = await book();
      await joined(c, doctor.user, "PA_old", { roomSid: "RM_old" });
      await joined(c, patient, "PA_p");
      expect((await stored(c.id)).status).toBe(S.SCHEDULED);
    });

    it("never reopens a consultation that ended", async () => {
      const c = await book({ status: S.CANCELLED });
      await joined(c, doctor.user, "PA_d");
      await joined(c, patient, "PA_p");
      expect((await stored(c.id)).status).toBe(S.CANCELLED);
    });

    it("ignores rooms, people and events that are not ours", async () => {
      const c = await book();
      const stranger = await data.createPatient();
      const replies = await Promise.all([
        joined(c, stranger, "PA_x"),
        sendCallEvent(app, { event: "room_started", room: "someone-elses" }),
        sendCallEvent(app, { event: "room_started", room: randomUUID() }),
        sendCallEvent(app, { event: "track_published", room: c.id }),
        sendCallEvent(app, { event: "participant_joined", room: c.id }),
      ]);
      expect(replies.map((r) => [r.statusCode, r.json().status])).toEqual(
        replies.map(() => [200, "ignored"]),
      );
      const ours = await sendCallEvent(app, {
        event: "room_started",
        room: c.id,
      });
      expect(ours.json().status).toBe("recorded");
    });

    it("a media server clock that runs ahead can't put the start in the future", async () => {
      const c = await book();
      const createdAt = Math.floor(minutesFromNow(60).getTime() / 1000);
      await joined(c, doctor.user, "PA_d", { createdAt });
      await joined(c, patient, "PA_p", { createdAt });
      const { actualStartTime } = await stored(c.id);
      expect(actualStartTime!.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it("401 without a valid signature over exactly this body", async () => {
      const c = await book();
      const payload = callEventBody({
        event: "participant_joined",
        room: c.id,
        identity: doctor.user.id,
      });
      const post = (body: string, authorization?: string) =>
        app.inject({
          method: "POST",
          url: "/api/v1/webhooks/livekit",
          headers: {
            "content-type": "application/webhook+json",
            ...(authorization ? { authorization } : {}),
          },
          payload: body,
        });
      const good = await signLiveKitWebhook(payload);
      const roomToken = (await token(c.id, patient)).json().data.room.token;
      const attempts = [
        await post(payload),
        await post(payload, "garbage"),
        await post(payload, await signLiveKitWebhook(payload, "x".repeat(40))),
        await post(payload.replace("joined", "left"), good),
        await post("", good),
        // Signed with the same secret, but it covers no body.
        await post(payload, roomToken),
      ];
      expect(attempts.map((r) => r.statusCode)).toEqual(
        attempts.map(() => 401),
      );
      expect(
        await prisma.consultationCallEvent.count({
          where: { consultationId: c.id },
        }),
      ).toBe(0);
      expect((await post(payload, good)).statusCode).toBe(200);
    });

    it("413 for an oversized body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/livekit",
        headers: { "content-type": "application/webhook+json" },
        payload: "x".repeat(65 * 1024),
      });
      expect(res.statusCode).toBe(413);
    });
  });
});
