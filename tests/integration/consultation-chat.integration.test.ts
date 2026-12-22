/**
 * Consultation chat (Phase 11): real sockets on two API instances that share
 * one Redis, plus the REST history and fallback.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  ConsultationType,
  type Consultation,
  type User,
} from "@prisma/client";
import WebSocket from "ws";
import { prisma } from "../../src/config/database.js";
import { getRedisClient } from "../../src/config/redis.js";
import { prometheusRegistry } from "../../src/infrastructure/observability/metrics.js";
import {
  MAX_FRAME_BYTES,
  MAX_FRAMES_PER_MINUTE,
} from "../../src/modules/chat/chat.gateway.js";
import {
  ChatConnection,
  ChatHub,
  MAX_SOCKETS_PER_USER,
} from "../../src/modules/chat/chat-hub.js";
import { issueTicket } from "../../src/modules/chat/chat-tickets.js";
import { MESSAGES_PER_MINUTE } from "../../src/modules/chat/chat.service.js";
import { CLOSE } from "../../src/modules/chat/chat.schemas.js";
import { startLocked } from "../../src/modules/consultations/auto-start.js";
import { channelOf } from "../../src/modules/consultations/consultation-events.js";
import { invalidateAuthState } from "../../src/shared/security/auth-state.js";
import { ChatClient, listen, type Frame } from "../helpers/chat.js";
import {
  authHeader,
  buildTestApp,
  CIPHERTEXT_PATTERN,
  TestData,
  type CreatedDoctor,
} from "../helpers/index.js";

const S = ConsultationStatus;

describe("Consultation chat (Phase 11)", () => {
  /** Two instances of the API, as behind a load balancer. */
  let app: FastifyInstance;
  let otherApp: FastifyInstance;
  let url: string;
  let otherUrl: string;
  const data = new TestData();
  const clients: ChatClient[] = [];
  let slots = 0;

  beforeAll(async () => {
    [app, otherApp] = await Promise.all([buildTestApp(), buildTestApp()]);
    [url, otherUrl] = await Promise.all([listen(app), listen(otherApp)]);
  });
  afterAll(async () => {
    for (const c of clients) c.socket.terminate();
    await data.cleanup();
    await Promise.all([app.close(), otherApp.close()]);
  });

  interface Visit {
    c: Consultation;
    patient: User;
    doctor: CreatedDoctor;
  }
  const visit = async (
    opts: {
      status?: ConsultationStatus;
      type?: ConsultationType;
      startsInMinutes?: number;
    } = {},
  ): Promise<Visit> => {
    const [patient, doctor] = await Promise.all([
      data.createPatient(),
      data.createDoctor(),
    ]);
    const { consultation } = await data.createBooking({
      patientId: patient.id,
      doctor: doctor.doctor,
      slot: await data.createSlot({
        doctorId: doctor.doctor.id,
        startsInMinutes: (opts.startsInMinutes ?? 5) + slots++ * 0.001,
      }),
      status: opts.status ?? S.IN_PROGRESS,
      consultationType: opts.type ?? ConsultationType.CHAT,
      paymentStatus: "SUCCESS",
    });
    return { c: consultation, patient, doctor };
  };

  const api = (
    method: "GET" | "POST" | "PATCH",
    path: string,
    user: User,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: authHeader(user),
      payload,
    });
  const ticketFor = (c: Consultation, user: User) =>
    api("POST", `/consultations/${c.id}/chat-ticket`, user);
  const open = (path: string, base = url) => {
    const client = new ChatClient(base + path);
    clients.push(client);
    return client;
  };
  const connect = async (c: Consultation, user: User, base = url) => {
    const res = await ticketFor(c, user);
    expect(res.statusCode).toBe(201);
    const client = open(res.json().data.path, base);
    await client.waitFor("ready");
    return client;
  };
  const say = (client: ChatClient, body: string, clientMessageId = newId()) => {
    client.send({ type: "message", clientMessageId, body });
    return clientMessageId;
  };
  const newId = () => randomUUID();
  const bodyOf = (f: Frame) => (f.message as { body: string }).body;

  describe("tickets", () => {
    it("opens one socket, once", async () => {
      const { c, patient } = await visit();
      const res = await ticketFor(c, patient);
      expect(res.headers["cache-control"]).toBe("no-store");
      const { path, ticket, expiresAt } = res.json().data;
      expect(path).toBe(`/ws/consultations/${c.id}?ticket=${ticket}`);
      expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(30_000);

      const first = open(path);
      expect(await first.waitFor("ready")).toEqual({
        type: "ready",
        consultationId: c.id,
        status: S.IN_PROGRESS,
        lastSeq: 0,
      });
      expect(await open(path).closeCode()).toBe(CLOSE.UNAUTHORIZED);
    });

    it("used by many at the same moment, it lets one in", async () => {
      const { c, patient } = await visit();
      const { path } = (await ticketFor(c, patient)).json().data;
      const attempts = Array.from({ length: 4 }, () => open(path));
      const results = await Promise.all(
        attempts.map((a) =>
          Promise.race([a.waitFor("ready").then(() => "in"), a.closeCode()]),
        ),
      );
      expect(results.filter((r) => r === "in")).toHaveLength(1);
      expect(results.filter((r) => r === CLOSE.UNAUTHORIZED)).toHaveLength(3);
    });

    it("an expired ticket is closed with 4401", async () => {
      const { c, patient } = await visit();
      const { ticket } = await issueTicket(
        {
          userId: patient.id,
          role: patient.role,
          consultationId: c.id,
          tokenVersion: 0,
        },
        1,
      );
      await new Promise((r) => setTimeout(r, 1100));
      const client = open(`/ws/consultations/${c.id}?ticket=${ticket}`);
      expect(await client.closed).toEqual({
        code: 4401,
        reason: "The ticket is invalid or has expired",
      });
    });

    it("4401 without a ticket, with a made-up one, or for another consultation", async () => {
      const { c, patient } = await visit();
      const other = await visit();
      const { ticket } = (await ticketFor(c, patient)).json().data;
      for (const path of [
        `/ws/consultations/${c.id}`,
        `/ws/consultations/${c.id}?ticket=`,
        `/ws/consultations/${c.id}?ticket=${"A".repeat(43)}`,
        `/ws/consultations/${c.id}?ticket=a&ticket=b`,
        `/ws/consultations/not-a-uuid?ticket=x`,
        `/ws/consultations/${other.c.id}?ticket=${ticket}`,
      ]) {
        expect(await open(path).closeCode(), path).toBe(4401);
      }
    });

    it("4401 when the session was revoked after the ticket was issued", async () => {
      const { c, patient } = await visit();
      const { path } = (await ticketFor(c, patient)).json().data;
      expect(
        (await api("POST", "/auth/logout-all", patient)).statusCode,
      ).toBeLessThan(300);
      expect(await open(path).closeCode()).toBe(4401);
    });

    it("403 for anyone but the two parties, 409 outside the time", async () => {
      const { c } = await visit();
      for (const user of [
        await data.createPatient(),
        (await data.createDoctor()).user,
        await data.createAdmin(),
      ]) {
        expect((await ticketFor(c, user)).statusCode).toBe(403);
      }
      const early = await visit({ status: S.SCHEDULED, startsInMinutes: 60 });
      expect((await ticketFor(early.c, early.patient)).json()).toMatchObject({
        status: 409,
        errorCode: "CONSULTATION_NOT_OPEN",
        errors: { reason: "TOO_EARLY" },
      });
    });

    it("the consultation ending between ticket and socket closes it with 4410", async () => {
      const { c, patient } = await visit();
      const { path } = (await ticketFor(c, patient)).json().data;
      await prisma.consultation.update({
        where: { id: c.id },
        data: { status: S.COMPLETED },
      });
      expect(await open(path).closeCode()).toBe(CLOSE.ENDED);
      // Turned away, so it takes up no place among the open sockets.
      await vi.waitFor(() => expect(app.chatHub.countFor(patient.id)).toBe(0));
      // Nor can anything start a consultation that is over.
      expect(await startLocked(prisma, c.id, new Date())).toBe(false);
    });

    it("a plain HTTP request gets a 426 problem, not an empty 404", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/ws/consultations/${randomUUID()}`,
      });
      expect(res.statusCode).toBe(426);
      expect(res.headers.upgrade).toBe("websocket");
      expect(res.json().errorCode).toBe("UPGRADE_REQUIRED");
    });
  });

  describe("messages", () => {
    it("reach the other party on another instance; the sender gets an ack", async () => {
      const { c, patient, doctor } = await visit();
      const p = await connect(c, patient);
      const d = await connect(c, doctor.user, otherUrl);

      const id = say(p, "नमस्ते doctor 🙏");
      const ack = await p.waitFor("ack");
      expect(ack).toMatchObject({
        clientMessageId: id,
        message: { seq: 1, senderId: patient.id, body: "नमस्ते doctor 🙏" },
      });
      const seen = await d.waitFor("message");
      expect(seen.message).toEqual(ack.message);

      say(d, "Hello! How can I help?");
      await p.waitFor(
        (f) => f.type === "message" && bodyOf(f) === "Hello! How can I help?",
      );
      const stored = await prisma.consultationMessage.findMany({
        where: { consultationId: c.id },
        orderBy: { seq: "asc" },
      });
      expect(stored.map((m) => m.seq)).toEqual([1, 2]);
      for (const m of stored) expect(m.body).toMatch(CIPHERTEXT_PATTERN);
    });

    it("cross Redis encrypted", async () => {
      const { c, patient } = await visit();
      const spy = getRedisClient().duplicate({ keyPrefix: "" });
      const heard: string[] = [];
      spy.on("message", (_channel, payload: string) => heard.push(payload));
      await spy.subscribe(channelOf(c.id));
      try {
        const p = await connect(c, patient);
        say(p, "my secret symptom");
        await p.waitFor("message");
        expect(heard).toHaveLength(1);
        expect(heard[0]).not.toContain("secret");
        expect(heard[0]).toMatch(CIPHERTEXT_PATTERN);
      } finally {
        spy.disconnect();
      }
    });

    it("frames sent before the server is ready are kept, in order", async () => {
      const { c, patient } = await visit();
      const { path } = (await ticketFor(c, patient)).json().data;
      const client = open(path);
      client.socket.on("open", () => {
        for (let i = 1; i <= 10; i++) say(client, `early ${i}`);
      });
      await client.waitFor((f) => f.type === "ack" && bodyOf(f) === "early 10");
      expect(client.frames[0]!.type).toBe("ready");
      expect(
        client.of("ack").map((f) => [(f.message as Frame).seq, bodyOf(f)]),
      ).toEqual(
        Array.from({ length: 10 }, (_, i) => [i + 1, `early ${i + 1}`]),
      );
    });

    it("both sending at once: numbered without gaps or repeats", async () => {
      const { c, patient, doctor } = await visit();
      const p = await connect(c, patient);
      const d = await connect(c, doctor.user, otherUrl);
      for (let i = 0; i < 15; i++) {
        say(p, `p${i}`);
        say(d, `d${i}`);
      }
      const all = (x: ChatClient) => () => x.of("message").length === 30;
      await Promise.all([p.waitFor(all(p)), d.waitFor(all(d))]);
      const seqs = (x: ChatClient) =>
        x.of("message").map((f) => (f.message as { seq: number }).seq);
      const expected = Array.from({ length: 30 }, (_, i) => i + 1);
      expect([...seqs(p)].sort((a, b) => a - b)).toEqual(expected);
      expect([...seqs(d)].sort((a, b) => a - b)).toEqual(expected);
    });

    it("a resend (lost ack) stores nothing new, even from two devices at once", async () => {
      const { c, patient } = await visit();
      const a = await connect(c, patient);
      const b = await connect(c, patient, otherUrl);
      const id = newId();
      say(a, "only once", id);
      say(b, "only once", id);
      say(a, "only once", id);
      await a.waitFor(() => a.of("ack").length === 2);
      await b.waitFor("ack");
      expect(
        new Set(
          [...a.of("ack"), ...b.of("ack")].map(
            (f) => (f.message as { id: string }).id,
          ),
        ).size,
      ).toBe(1);
      expect(
        await prisma.consultationMessage.count({
          where: { consultationId: c.id },
        }),
      ).toBe(1);

      say(a, "something else", id);
      expect(await a.waitFor("error")).toMatchObject({
        code: "CONFLICT",
        clientMessageId: id,
      });
    });

    it("bad frames get an error and the socket stays usable", async () => {
      const { c, patient } = await visit();
      const p = await connect(c, patient);
      const bad: unknown[] = [
        "not json",
        "null",
        [],
        { type: "admin" },
        {
          type: "message",
          clientMessageId: "too-long1",
          body: "x".repeat(4001),
        },
        { type: "message", clientMessageId: "blank-msg", body: "   " },
      ];
      for (const frame of bad) p.send(frame);
      p.socket.send(Buffer.from([1, 2, 3]));
      p.send({ type: "ping" });
      await p.waitFor("pong");
      const errors = p.of("error");
      expect(errors.map((e) => e.code)).toEqual(
        Array(bad.length + 1).fill("INVALID_FRAME"),
      );
      expect(errors.map((e) => e.clientMessageId).filter(Boolean)).toEqual([
        "too-long1",
        "blank-msg",
      ]);
      expect(
        await prisma.consultationMessage.count({
          where: { consultationId: c.id },
        }),
      ).toBe(0);
    });

    it("a frame over the size limit closes the socket with 1009", async () => {
      const { c, patient } = await visit();
      const p = await connect(c, patient);
      p.send("x".repeat(MAX_FRAME_BYTES + 1));
      expect(await p.closeCode()).toBe(1009);
    });

    it("typing goes to the other party only, is not stored, and is throttled", async () => {
      const { c, patient, doctor } = await visit();
      const p = await connect(c, patient);
      const d = await connect(c, doctor.user, otherUrl);
      for (let i = 0; i < 5; i++) p.send({ type: "typing", isTyping: true });
      p.send({ type: "typing", isTyping: false });
      await d.waitFor((f) => f.type === "typing" && f.isTyping === false);
      expect(d.of("typing")).toEqual([
        { type: "typing", userId: patient.id, isTyping: true },
        { type: "typing", userId: patient.id, isTyping: false },
      ]);
      expect(p.of("typing")).toEqual([]);
    });
  });

  describe("limits", () => {
    it("messages per user per minute, over the socket and REST together", async () => {
      const { c, patient, doctor } = await visit();
      const key = `chat:rate:${patient.id}`;
      await getRedisClient().set(key, MESSAGES_PER_MINUTE - 1, "EX", 60);
      const p = await connect(c, patient);
      say(p, "the last one allowed");
      await p.waitFor("ack");
      const id = say(p, "one too many");
      expect(await p.waitFor("error")).toMatchObject({
        code: "RATE_LIMIT_EXCEEDED",
        clientMessageId: id,
      });
      const rest = await api(
        "POST",
        `/consultations/${c.id}/messages`,
        patient,
        { clientMessageId: newId(), body: "or over REST" },
      );
      expect(rest.statusCode).toBe(429);
      // The other party is not affected.
      const d = await connect(c, doctor.user);
      say(d, "still here");
      await d.waitFor("ack");
    });

    it("a client that floods frames is cut off with 4429", async () => {
      const { c, patient } = await visit();
      const p = await connect(c, patient);
      for (let i = 0; i <= MAX_FRAMES_PER_MINUTE; i++) {
        p.send({ type: "ping" });
      }
      expect(await p.closeCode()).toBe(CLOSE.TOO_MANY);
    });

    it(`at most ${MAX_SOCKETS_PER_USER} sockets per user, and closing one frees it`, async () => {
      const { c, patient, doctor } = await visit();
      const mine: ChatClient[] = [];
      for (let i = 0; i < MAX_SOCKETS_PER_USER; i++) {
        mine.push(await connect(c, patient));
      }
      const { path } = (await ticketFor(c, patient)).json().data;
      expect(await open(path).closeCode()).toBe(CLOSE.TOO_MANY);
      await connect(c, doctor.user);

      mine[0]!.socket.close();
      await mine[0]!.closed;
      await vi.waitFor(() =>
        expect(app.chatHub.countFor(patient.id)).toBe(MAX_SOCKETS_PER_USER - 1),
      );
      await connect(c, patient);
    });
  });

  describe("the consultation's life", () => {
    it("a chat consultation starts when both have written, exactly once", async () => {
      const { c, patient, doctor } = await visit({ status: S.SCHEDULED });
      const p = await connect(c, patient);
      const d = await connect(c, doctor.user, otherUrl);
      say(p, "hello?");
      say(p, "anyone there?");
      await p.waitFor(() => p.of("ack").length === 2);
      const status = async () =>
        (await prisma.consultation.findUniqueOrThrow({ where: { id: c.id } }))
          .status;
      expect(await status()).toBe(S.SCHEDULED);

      say(d, "Good morning");
      expect(await p.waitFor("status")).toEqual({
        type: "status",
        status: S.IN_PROGRESS,
      });
      expect(await status()).toBe(S.IN_PROGRESS);
      say(p, "Good morning!");
      await p.waitFor(() => p.of("ack").length === 3);
      expect(
        await prisma.auditLog.findMany({
          where: {
            resourceId: c.id,
            action: "CONSULTATION_STATUS_IN_PROGRESS",
          },
        }),
      ).toMatchObject([{ actorRole: "SYSTEM", metadata: { via: "chat" } }]);
    });

    it("messages in a video consultation do not start it (the call does)", async () => {
      const { c, patient, doctor } = await visit({
        status: S.SCHEDULED,
        type: ConsultationType.VIDEO,
      });
      const p = await connect(c, patient);
      const d = await connect(c, doctor.user);
      say(p, "camera trouble");
      await p.waitFor("ack");
      say(d, "take your time");
      await d.waitFor("ack");
      const now = await prisma.consultation.findUniqueOrThrow({
        where: { id: c.id },
      });
      expect(now.status).toBe(S.SCHEDULED);
    });

    it("completing it tells everyone and closes their sockets with 4410", async () => {
      const { c, patient, doctor } = await visit();
      const p = await connect(c, patient, otherUrl);
      const d = await connect(c, doctor.user);
      say(p, "thank you");
      await p.waitFor("ack");
      const done = await api(
        "PATCH",
        `/consultations/${c.id}/status`,
        doctor.user,
        { status: "COMPLETED" },
      );
      expect(done.statusCode).toBe(200);
      for (const client of [p, d]) {
        expect(await client.closeCode()).toBe(CLOSE.ENDED);
        expect(client.of("status")).toEqual([
          { type: "status", status: S.COMPLETED },
        ]);
      }
      // Over for writing, still there for reading.
      const write = await api(
        "POST",
        `/consultations/${c.id}/messages`,
        patient,
        { clientMessageId: newId(), body: "one more thing" },
      );
      expect(write.json().errors).toEqual({ reason: "ENDED" });
      const read = await api("GET", `/consultations/${c.id}/messages`, patient);
      expect(read.json().data.messages).toHaveLength(1);
    });
  });

  describe("REST", () => {
    const send = (v: Visit, user: User, body: string, id = newId()) =>
      api("POST", `/consultations/${v.c.id}/messages`, user, {
        clientMessageId: id,
        body,
      });

    it("sending: 201, 200 for a resend, and connected clients hear it", async () => {
      const v = await visit();
      const d = await connect(v.c, v.doctor.user);
      const id = newId();
      const first = await send(v, v.patient, "from a bad network", id);
      expect(first.statusCode).toBe(201);
      const again = await send(v, v.patient, "from a bad network", id);
      expect(again.statusCode).toBe(200);
      expect(again.json().data).toEqual(first.json().data);
      expect((await send(v, v.patient, "different", id)).statusCode).toBe(409);
      expect((await d.waitFor("message")).message).toEqual(
        first.json().data.message,
      );
      expect(d.of("message")).toHaveLength(1);
    });

    it("a resend after the consultation ended still gets its answer", async () => {
      const v = await visit();
      const id = newId();
      await send(v, v.patient, "bye", id);
      await prisma.consultation.update({
        where: { id: v.c.id },
        data: { status: S.COMPLETED },
      });
      expect((await send(v, v.patient, "bye", id)).statusCode).toBe(200);
      expect((await send(v, v.patient, "bye")).statusCode).toBe(409);
    });

    it("history pages back from the newest and forward from a cursor", async () => {
      const v = await visit();
      for (let i = 1; i <= 7; i++) await send(v, v.patient, `m${i}`);
      const page = async (query: string) => {
        const res = await api(
          "GET",
          `/consultations/${v.c.id}/messages?${query}`,
          v.doctor.user,
        );
        expect(res.statusCode).toBe(200);
        const { messages, hasMore } = res.json().data;
        return [messages.map((m: { seq: number }) => m.seq), hasMore];
      };
      expect(await page("limit=3")).toEqual([[5, 6, 7], true]);
      expect(await page("limit=3&before=5")).toEqual([[2, 3, 4], true]);
      expect(await page("limit=3&before=2")).toEqual([[1], false]);
      expect(await page("limit=3&after=3")).toEqual([[4, 5, 6], true]);
      expect(await page("limit=3&after=4")).toEqual([[5, 6, 7], false]);
      expect(await page("after=7")).toEqual([[], false]);
      const both = await api(
        "GET",
        `/consultations/${v.c.id}/messages?before=3&after=1`,
        v.doctor.user,
      );
      expect(both.statusCode).toBe(400);
      expect(
        await prisma.auditLog.count({
          where: {
            resourceId: v.c.id,
            action: "CONSULTATION_MESSAGES_VIEWED",
            actorId: v.doctor.user.id,
          },
        }),
      ).toBe(6);
    });

    it("is closed to everyone else, administrators included", async () => {
      const v = await visit();
      await send(v, v.patient, "private");
      for (const user of [
        await data.createPatient(),
        (await data.createDoctor()).user,
        await data.createAdmin(),
      ]) {
        const read = await api(
          "GET",
          `/consultations/${v.c.id}/messages`,
          user,
        );
        expect(read.statusCode).toBe(403);
        expect(read.body).not.toContain("private");
        expect((await send(v, user, "let me in")).statusCode).toBe(403);
      }
    });
  });

  describe("staying healthy", () => {
    it("the heartbeat closes sockets of revoked, deactivated and ended ones", async () => {
      const revoked = await visit();
      const ended = await visit();
      const fine = await visit();
      const a = await connect(revoked.c, revoked.patient);
      const b = await connect(ended.c, ended.patient);
      const ok = await connect(fine.c, fine.patient);
      const off = await connect(fine.c, fine.doctor.user);

      expect(
        (await api("POST", "/auth/logout-all", revoked.patient)).statusCode,
      ).toBeLessThan(300);
      await prisma.user.update({
        where: { id: fine.doctor.user.id },
        data: { isActive: false },
      });
      await invalidateAuthState(fine.doctor.user.id);
      // Straight in the database: as if the announcement had been lost.
      await prisma.consultation.update({
        where: { id: ended.c.id },
        data: { status: S.COMPLETED },
      });

      await app.chatHub.checkConnections();
      expect(await a.closeCode()).toBe(CLOSE.UNAUTHORIZED);
      expect(await off.closeCode()).toBe(CLOSE.UNAUTHORIZED);
      expect(await b.closeCode()).toBe(CLOSE.ENDED);
      ok.send({ type: "ping" });
      await ok.waitFor("pong");
      expect(ok.socket.readyState).toBe(WebSocket.OPEN);
    });

    it("the heartbeat drops a connection that stopped answering", async () => {
      const { c, patient } = await visit();
      const p = await connect(c, patient);
      p.socket.pause(); // no pongs from here on
      await app.chatHub.checkConnections();
      await app.chatHub.checkConnections();
      await vi.waitFor(() => expect(app.chatHub.countFor(patient.id)).toBe(0));
    });

    it("after a lost Redis connection clients are told to resync, and events flow again", async () => {
      const { c, patient, doctor } = await visit();
      const p = await connect(c, patient);
      const d = await connect(c, doctor.user, otherUrl);
      await getRedisClient().call("CLIENT", "KILL", "TYPE", "pubsub");
      await Promise.all([p.waitFor("resync"), d.waitFor("resync")]);
      say(p, "back again");
      expect(bodyOf(await d.waitFor("message"))).toBe("back again");
    });

    it("when publishing fails, clients on this instance still hear it", async () => {
      const { c, patient, doctor } = await visit();
      const p = await connect(c, patient);
      const d = await connect(c, doctor.user);
      const publish = vi
        .spyOn(getRedisClient(), "publish")
        .mockRejectedValueOnce(new Error("redis down"));
      try {
        say(p, "can you hear me?");
        await p.waitFor("ack");
        expect(bodyOf(await d.waitFor("message"))).toBe("can you hear me?");
      } finally {
        publish.mockRestore();
      }
    });

    it("a hub that can't subscribe refuses instead of staying silent", async () => {
      const hub = new ChatHub(60_000, "redis://127.0.0.1:9");
      const socket = {
        on: () => undefined,
      } as unknown as ConstructorParameters<typeof ChatConnection>[0];
      const conn = new ChatConnection(socket, {
        userId: randomUUID(),
        role: "PATIENT",
        consultationId: randomUUID(),
        tokenVersion: 0,
      });
      await expect(hub.join(conn)).rejects.toThrow();
      hub.leave(conn);
      await hub.close();
    });

    it("counts open sockets, and an instance that stops says goodbye with 1001", async () => {
      const third = await buildTestApp();
      const base = await listen(third);
      const { c, patient } = await visit();
      const gauge = async () =>
        Number(
          /amrutam_chat_connections (\d+)/.exec(
            await prometheusRegistry.metrics(),
          )![1],
        );
      const before = await gauge();
      const p = await connect(c, patient, base);
      expect(await gauge()).toBe(before + 1);
      const started = Date.now();
      await third.close();
      expect(Date.now() - started).toBeLessThan(4000);
      expect(await p.closeCode()).toBe(CLOSE.GOING_AWAY);
      expect(await gauge()).toBe(before);
    });
  });
});
