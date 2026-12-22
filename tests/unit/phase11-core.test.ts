/** Phase 11 rules without I/O: when the parties may talk, who is in a call, what is accepted. */
import { ConsultationStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { refinedEnvironmentSchema } from "../../src/config/environment.js";
import { MAX_FRAME_BYTES } from "../../src/modules/chat/chat.gateway.js";
import {
  clientFrameSchema,
  MAX_MESSAGE_LENGTH,
  messageHistoryQuerySchema,
} from "../../src/modules/chat/chat.schemas.js";
import { toMessageDto } from "../../src/modules/chat/chat.service.js";
import { intakeAnswersSchema } from "../../src/modules/consultations/consultations.schemas.js";
import {
  canCommunicate,
  canShareFiles,
} from "../../src/modules/consultations/open-window.js";
import { presentParticipants } from "../../src/modules/video/video.service.js";
import { encryptData } from "../../src/shared/security/crypto.js";
import { redactSensitive, REDACTED } from "../../src/shared/security/redact.js";

const S = ConsultationStatus;
const start = new Date("2027-03-01T10:00:00Z");
const end = new Date("2027-03-01T10:30:00Z");
const check = (status: ConsultationStatus, now: string) => {
  const r = canCommunicate(
    { status, scheduledStartTime: start, scheduledEndTime: end },
    new Date(now),
  );
  return r.ok ? "OPEN" : r.reason;
};

describe("canCommunicate", () => {
  it.each([
    ["2027-03-01T09:49:59.999Z", "TOO_EARLY"],
    ["2027-03-01T09:50:00.000Z", "OPEN"],
    ["2027-03-01T10:29:59.999Z", "OPEN"],
    ["2027-03-01T10:30:00.000Z", "TOO_LATE"],
  ])("a scheduled consultation at %s is %s", (now, expected) => {
    expect(check(S.SCHEDULED, now)).toBe(expected);
  });

  it("one in progress is open whatever the time (it may run over)", () => {
    expect(check(S.IN_PROGRESS, "2027-03-01T09:00:00Z")).toBe("OPEN");
    expect(check(S.IN_PROGRESS, "2027-03-01T13:00:00Z")).toBe("OPEN");
  });

  it("an unpaid or finished one never is", () => {
    const now = "2027-03-01T10:05:00Z";
    expect(check(S.PENDING_PAYMENT, now)).toBe("NOT_CONFIRMED");
    for (const s of [S.COMPLETED, S.CANCELLED, S.NO_SHOW]) {
      expect(check(s, now)).toBe("ENDED");
    }
  });
});

describe("canShareFiles", () => {
  it.each([
    [S.PENDING_PAYMENT, "NOT_CONFIRMED"],
    [S.SCHEDULED, "OPEN"],
    [S.IN_PROGRESS, "OPEN"],
    [S.COMPLETED, "ENDED"],
    [S.CANCELLED, "ENDED"],
    [S.NO_SHOW, "ENDED"],
  ])("%s: %s", (status, expected) => {
    const r = canShareFiles(status);
    expect(r.ok ? "OPEN" : r.reason).toBe(expected);
  });
});

describe("presentParticipants", () => {
  const e = (type: string, who: string, sid: string) => ({
    type: `participant_${type}`,
    participantId: who,
    participantSid: sid,
  });
  const present = (...events: ReturnType<typeof e>[]) =>
    [...presentParticipants(events)].sort();

  it("counts who joined and has not left", () => {
    const doc = e("joined", "doc", "1");
    const pat = e("joined", "pat", "2");
    expect(present()).toEqual([]);
    expect(present(doc, pat)).toEqual(["doc", "pat"]);
    expect(present(doc, pat, e("left", "doc", "1"))).toEqual(["pat"]);
    expect(present(doc, e("connection_aborted", "doc", "1"))).toEqual([]);
  });

  it("a rejoin counts", () => {
    expect(
      present(
        e("joined", "doc", "1"),
        e("left", "doc", "1"),
        e("joined", "doc", "3"),
      ),
    ).toEqual(["doc"]);
  });

  it("a leave that arrives before its join still counts as gone", () => {
    expect(present(e("left", "doc", "1"), e("joined", "doc", "1"))).toEqual([]);
  });
});

describe("chat input", () => {
  const message = (over: object = {}) =>
    clientFrameSchema.safeParse({
      type: "message",
      clientMessageId: "abcd-1234",
      body: "hello",
      ...over,
    });

  it("accepts the three kinds of frame and trims a message", () => {
    expect(message({ body: "  hi  " }).data).toMatchObject({ body: "hi" });
    expect(clientFrameSchema.safeParse({ type: "ping" }).success).toBe(true);
    expect(
      clientFrameSchema.safeParse({ type: "typing", isTyping: false }).success,
    ).toBe(true);
  });

  it.each([
    ["no text", { body: "" }],
    ["only spaces", { body: "  \n " }],
    ["too much text", { body: "x".repeat(MAX_MESSAGE_LENGTH + 1) }],
    ["an object as text", { body: { a: 1 } }],
    ["a short id", { clientMessageId: "abc" }],
    ["an id with odd characters", { clientMessageId: "abcd 1234!" }],
    ["an unknown field", { senderId: "someone-else" }],
    ["an unknown type", { type: "admin" }],
  ])("refuses a message with %s", (_name, over) => {
    expect(message(over).success).toBe(false);
  });

  it("the longest message fits in a frame, however it is encoded", () => {
    const frame = JSON.stringify({
      type: "message",
      clientMessageId: "x".repeat(64),
      body: "\u0001".repeat(MAX_MESSAGE_LENGTH), // six bytes each in JSON
    });
    expect(Buffer.byteLength(frame)).toBeGreaterThan(6 * MAX_MESSAGE_LENGTH);
    expect(Buffer.byteLength(frame)).toBeLessThan(MAX_FRAME_BYTES);
  });

  it("history pages go one way at a time", () => {
    const parse = (q: object) => messageHistoryQuerySchema.safeParse(q);
    expect(parse({}).data).toEqual({ limit: 50 });
    expect(parse({ after: "0" }).data).toMatchObject({ after: 0 });
    expect(parse({ before: "5", after: "1" }).success).toBe(false);
    expect(parse({ before: "0" }).success).toBe(false);
    expect(parse({ limit: "101" }).success).toBe(false);
    expect(parse({ after: "99999999999" }).success).toBe(false);
  });

  it("a stored message that was tampered with is withheld", () => {
    const row = {
      id: "m1",
      seq: 1,
      senderId: "u1",
      clientMessageId: "abcd-1234",
      createdAt: new Date("2027-01-01T00:00:00Z"),
    };
    const body = encryptData("hello");
    expect(toMessageDto({ ...row, body })).toMatchObject({
      body: "hello",
      createdAt: "2027-01-01T00:00:00.000Z",
    });
    const flipped = body.slice(0, -1) + (body.endsWith("0") ? "1" : "0");
    expect(toMessageDto({ ...row, body: flipped }).body).toBeNull();
    expect(toMessageDto({ ...row, body: "plaintext" }).body).toBeNull();
  });
});

describe("intake answers", () => {
  const answers = {
    symptoms: "Headache after meals",
    duration: "3 weeks",
    currentMedicines: ["Triphala"],
    allergies: [],
  };
  const ok = (over: object) =>
    intakeAnswersSchema.safeParse({ ...answers, ...over }).success;

  it("needs every answer, with none given as an empty list", () => {
    expect(intakeAnswersSchema.parse(answers)).toEqual({
      ...answers,
      notes: null,
    });
    for (const key of Object.keys(answers)) {
      expect(ok({ [key]: undefined }), key).toBe(false);
    }
  });

  it("is bounded and strict", () => {
    expect(ok({ symptoms: "x".repeat(2001) })).toBe(false);
    expect(ok({ allergies: Array(51).fill("dust") })).toBe(false);
    expect(ok({ allergies: [" "] })).toBe(false);
    expect(ok({ patientId: "someone" })).toBe(false);
  });

  it("is redacted from logs and audit metadata", () => {
    expect(
      redactSensitive({
        symptoms: "x",
        allergies: ["y"],
        currentMedicines: [],
      }),
    ).toEqual({
      symptoms: REDACTED,
      allergies: REDACTED,
      currentMedicines: REDACTED,
    });
  });
});

describe("LiveKit settings", () => {
  const issues = (over: Record<string, string>) => {
    const r = refinedEnvironmentSchema.safeParse({ ...process.env, ...over });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };

  it("calls are encrypted in production, except on the same machine", () => {
    const url = (u: string) =>
      issues({
        NODE_ENV: "production",
        APP_PUBLIC_URL: "https://app.example",
        API_PUBLIC_URL: "https://api.example",
        LIVEKIT_PUBLIC_URL: u,
      });
    expect(url("wss://calls.example")).toEqual([]);
    expect(url("ws://localhost:7880")).toEqual([]);
    expect(url("ws://calls.example")).toEqual(["LIVEKIT_PUBLIC_URL"]);
    // The host itself counts, not a name that merely starts with it.
    expect(url("ws://localhost.evil.example")).toEqual(["LIVEKIT_PUBLIC_URL"]);
  });

  it("checks the protocols and the secret", () => {
    expect(issues({ LIVEKIT_URL: "ws://localhost:7880" })).toEqual([
      "LIVEKIT_URL",
    ]);
    expect(issues({ LIVEKIT_PUBLIC_URL: "http://localhost:7880" })).toEqual([
      "LIVEKIT_PUBLIC_URL",
    ]);
    expect(issues({ LIVEKIT_API_SECRET: "short" })).toEqual([
      "LIVEKIT_API_SECRET",
    ]);
    expect(
      issues({ LIVEKIT_API_SECRET: process.env.PAYMENT_WEBHOOK_SECRET! }),
    ).toEqual(["LIVEKIT_API_SECRET"]);
  });
});
