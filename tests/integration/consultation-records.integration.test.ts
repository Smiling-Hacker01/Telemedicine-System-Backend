/**
 * Shared files, the pre-visit form and a doctor's own patient history
 * (Phase 11), with real object storage.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  type Consultation,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { getObjectStorage } from "../../src/infrastructure/storage/object-storage.js";
import {
  AttachmentsService,
  MAX_ATTACHMENTS,
} from "../../src/modules/consultations/attachments.service.js";
import { IntakeService } from "../../src/modules/consultations/intake.service.js";
import { encryptData } from "../../src/shared/security/crypto.js";
import { FixedClock } from "../../src/shared/time/clock.js";
import {
  authHeader,
  buildTestApp,
  CIPHERTEXT_PATTERN,
  TestData,
  type CreatedDoctor,
} from "../helpers/index.js";
import {
  deleteStoredObjects,
  PDF,
  sendToStorage,
  uploadPdf,
} from "../helpers/storage.js";

const S = ConsultationStatus;
const PURPOSE = "consultation-attachment";

describe("Consultation records (Phase 11)", () => {
  let app: FastifyInstance;
  const data = new TestData();
  let patient: User;
  let doctor: CreatedDoctor;
  let slots = 0;

  beforeAll(async () => {
    await getObjectStorage().ensureBucket();
    app = await buildTestApp();
    patient = await data.createPatient();
    doctor = await data.createDoctor();
  });
  afterAll(async () => {
    await deleteStoredObjects([patient.id, doctor.user.id]);
    await data.cleanup();
    await app.close();
  });

  const book = async (
    opts: {
      status?: ConsultationStatus;
      startsInMinutes?: number;
      patient?: User;
      doctor?: CreatedDoctor;
      notes?: string;
    } = {},
  ): Promise<Consultation> => {
    const d = opts.doctor ?? doctor;
    const { consultation } = await data.createBooking({
      patientId: (opts.patient ?? patient).id,
      doctor: d.doctor,
      slot: await data.createSlot({
        doctorId: d.doctor.id,
        startsInMinutes: (opts.startsInMinutes ?? 60) + slots++ * 0.001,
      }),
      status: opts.status ?? S.SCHEDULED,
      paymentStatus: "SUCCESS",
      notes: opts.notes,
    });
    return consultation;
  };
  const api = (
    method: "GET" | "POST",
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
  const outsiders = async () => [
    await data.createPatient(),
    (await data.createDoctor()).user,
    await data.createAdmin(),
  ];

  describe("attachments", () => {
    const upload = (user: User, filename?: string) =>
      uploadPdf(app, authHeader(user).authorization, {
        purpose: PURPOSE,
        filename,
      });
    const attach = (c: Consultation, user: User, fileId: string) =>
      api("POST", `/consultations/${c.id}/attachments`, user, { fileId });
    /** A READY file without going through storage. */
    const readyFile = (owner: User, over: object = {}) =>
      prisma.fileUpload.create({
        data: {
          ownerId: owner.id,
          purpose: PURPOSE,
          objectKey: `${PURPOSE}/${randomUUID()}`,
          filename: "scan.pdf",
          contentType: "application/pdf",
          maxBytes: 100,
          sizeBytes: 100,
          status: "READY",
          expiresAt: new Date(),
          ...over,
        },
      });

    it("the patient shares a report; the doctor lists and downloads the very bytes", async () => {
      const c = await book();
      const fileId = await upload(patient, "blood test.pdf");
      const added = await attach(c, patient, fileId);
      expect(added.statusCode).toBe(201);
      const { attachment } = added.json().data;
      expect(attachment).toMatchObject({
        filename: "blood test.pdf",
        contentType: "application/pdf",
        sizeBytes: PDF.length,
        uploadedById: patient.id,
      });

      const list = await api(
        "GET",
        `/consultations/${c.id}/attachments`,
        doctor.user,
      );
      expect(list.json().data.attachments).toEqual([attachment]);

      const link = await api(
        "GET",
        `/consultations/${c.id}/attachments/${attachment.id}/download`,
        doctor.user,
      );
      expect(link.statusCode).toBe(200);
      expect(link.headers["cache-control"]).toBe("no-store");
      const file = await fetch(link.json().data.download.url);
      expect(Buffer.from(await file.arrayBuffer())).toEqual(PDF);
      // The files API itself still only knows the owner.
      expect(
        (await api("GET", `/files/${fileId}`, doctor.user)).statusCode,
      ).toBe(404);

      const audits = await prisma.auditLog.findMany({
        where: { actorId: doctor.user.id, resourceId: { in: [c.id, fileId] } },
      });
      expect(audits.map((a) => a.action).sort()).toEqual([
        "CONSULTATION_ATTACHMENTS_VIEWED",
        "FILE_DOWNLOAD_URL_ISSUED",
      ]);
      expect(
        audits.find((a) => a.action === "FILE_DOWNLOAD_URL_ISSUED")!.metadata,
      ).toMatchObject({ consultationId: c.id, ownAccess: false });
    });

    it("content that is not what it claims to be can't be shared", async () => {
      const started = await api("POST", "/files/uploads", patient, {
        purpose: PURPOSE,
        filename: "scan.png",
        contentType: "image/png",
        sizeBytes: PDF.length,
      });
      const { file, upload: form } = started.json().data;
      // Declared a PNG, sent a PDF.
      expect(await sendToStorage(form, PDF, "image/png")).toBeLessThan(300);
      const done = await api("POST", `/files/${file.id}/complete`, patient);
      expect(done.json()).toMatchObject({
        status: 422,
        errorCode: "FILE_REJECTED",
      });
      const c = await book();
      expect((await attach(c, patient, file.id)).json()).toMatchObject({
        status: 409,
        errorCode: "FILE_NOT_AVAILABLE",
      });
    });

    it("refuses other people's files, other purposes and unfinished uploads", async () => {
      const c = await book();
      const theirs = await readyFile(doctor.user);
      expect((await attach(c, patient, theirs.id)).statusCode).toBe(404);
      expect((await attach(c, patient, randomUUID())).statusCode).toBe(404);
      const licence = await readyFile(doctor.user, {
        purpose: "doctor-verification",
      });
      expect((await attach(c, doctor.user, licence.id)).statusCode).toBe(400);
      const pending = await readyFile(patient, { status: "PENDING" });
      expect((await attach(c, patient, pending.id)).statusCode).toBe(409);
    });

    it("a file belongs to one consultation; attaching it again is harmless", async () => {
      const [a, b] = [await book(), await book()];
      const file = await readyFile(patient);
      const replies = await Promise.all(
        [a, a, a].map((c) => attach(c, patient, file.id)),
      );
      expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
      expect(
        new Set(replies.map((r) => r.json().data.attachment.id)).size,
      ).toBe(1);
      expect((await attach(b, patient, file.id)).statusCode).toBe(409);

      // Racing into two consultations: exactly one wins.
      for (let i = 0; i < 5; i++) {
        const contested = await readyFile(patient);
        const outcomes = (
          await Promise.all([
            attach(a, patient, contested.id),
            attach(b, patient, contested.id),
          ])
        ).map((r) => r.json().errorCode ?? "shared");
        expect(outcomes.sort()).toEqual(["CONFLICT", "shared"]);
      }
    });

    it(`holds at most ${MAX_ATTACHMENTS}, also under concurrency`, async () => {
      const c = await book();
      const files = await Promise.all(
        Array.from({ length: MAX_ATTACHMENTS + 4 }, () => readyFile(patient)),
      );
      await prisma.consultationAttachment.createMany({
        data: files.slice(0, MAX_ATTACHMENTS - 1).map((f) => ({
          consultationId: c.id,
          fileId: f.id,
          uploadedById: patient.id,
        })),
      });
      const codes = (
        await Promise.all(
          files.slice(MAX_ATTACHMENTS - 1).map((f) => attach(c, patient, f.id)),
        )
      ).map((r) => r.statusCode);
      expect(codes.sort()).toEqual([201, 409, 409, 409, 409]);
    });

    it.each([
      [S.PENDING_PAYMENT, "NOT_CONFIRMED"],
      [S.COMPLETED, "ENDED"],
      [S.CANCELLED, "ENDED"],
    ])("nothing can be added while %s", async (status, reason) => {
      const c = await book({ status });
      const file = await readyFile(patient);
      expect((await attach(c, patient, file.id)).json()).toMatchObject({
        status: 409,
        errors: { reason },
      });
    });

    it("is closed to outsiders, and an id from another consultation is not found", async () => {
      const c = await book();
      const added = await attach(c, patient, (await readyFile(patient)).id);
      const { id } = added.json().data.attachment;
      const base = `/consultations/${c.id}/attachments`;
      for (const user of await outsiders()) {
        expect((await api("GET", base, user)).statusCode).toBe(403);
        expect(
          (await api("GET", `${base}/${id}/download`, user)).statusCode,
        ).toBe(403);
        const own = await readyFile(user);
        expect((await attach(c, user, own.id)).statusCode).toBe(403);
      }
      const other = await book();
      const wrong = await api(
        "GET",
        `/consultations/${other.id}/attachments/${id}/download`,
        patient,
      );
      expect(wrong.statusCode).toBe(404);
      await expect(
        new AttachmentsService().download(other.id, id, {
          userId: patient.id,
          role: patient.role,
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe("intake form", () => {
    const answers = {
      symptoms: "Bloating after dinner",
      duration: "Three weeks",
      currentMedicines: ["Metformin 500 mg"],
      allergies: ["Penicillin"],
      notes: "Worse on weekends",
    };
    const submit = (c: Consultation, user: User, over: object = {}) =>
      api("POST", `/consultations/${c.id}/intake`, user, {
        ...answers,
        ...over,
      });
    const read = (c: Consultation, user: User) =>
      api("GET", `/consultations/${c.id}/intake`, user);

    it("the patient sends it, the doctor reads it, and it is stored encrypted", async () => {
      const c = await book({ status: S.PENDING_PAYMENT });
      const before = await api("GET", `/consultations/${c.id}`, doctor.user);
      expect(before.json().data.consultation.hasIntake).toBe(false);
      expect((await read(c, doctor.user)).statusCode).toBe(404);

      const sent = await submit(c, patient);
      expect(sent.statusCode).toBe(201);
      const seen = await read(c, doctor.user);
      expect(seen.json().data.intake).toEqual(sent.json().data.intake);
      expect(seen.json().data.intake).toMatchObject({
        consultationId: c.id,
        ...answers,
      });
      const after = await api("GET", `/consultations/${c.id}`, doctor.user);
      expect(after.json().data.consultation.hasIntake).toBe(true);

      const row = await prisma.consultationIntake.findUniqueOrThrow({
        where: { consultationId: c.id },
      });
      expect(row.payload).toMatch(CIPHERTEXT_PATTERN);
      const audits = await prisma.auditLog.findMany({
        where: { resourceId: c.id, action: { contains: "INTAKE" } },
        orderBy: { timestamp: "asc" },
      });
      expect(audits.map((a) => a.action)).toEqual([
        "CONSULTATION_INTAKE_SUBMITTED",
        "CONSULTATION_INTAKE_VIEWED",
      ]);
      expect(JSON.stringify(audits)).not.toContain("Bloating");
    });

    it("once only, also when sent twice at the same moment", async () => {
      const c = await book();
      const replies = await Promise.all(
        [1, 2, 3].map(() => submit(c, patient)),
      );
      expect(replies.map((r) => r.json().errorCode ?? "stored").sort()).toEqual(
        ["INTAKE_ALREADY_SUBMITTED", "INTAKE_ALREADY_SUBMITTED", "stored"],
      );
      expect((await submit(c, patient)).json().errorCode).toBe(
        "INTAKE_ALREADY_SUBMITTED",
      );
    });

    it("409 from the start time on, to the millisecond", async () => {
      const c = await book();
      const user = { userId: patient.id, role: patient.role };
      const at = (ms: number) =>
        new IntakeService(
          new FixedClock(c.scheduledStartTime.getTime() + ms),
        ).submit(c.id, user, answers);
      await expect(at(0)).rejects.toMatchObject({
        statusCode: 409,
        errorCode: "INTAKE_CLOSED",
      });
      await expect(at(-1)).resolves.toMatchObject({
        symptoms: answers.symptoms,
      });

      const past = await book({ startsInMinutes: -5 });
      expect((await submit(past, patient)).json()).toMatchObject({
        status: 409,
        errorCode: "INTAKE_CLOSED",
      });
    });

    it.each([S.IN_PROGRESS, S.COMPLETED, S.CANCELLED, S.NO_SHOW])(
      "409 while %s, even before the start time",
      async (status) => {
        const c = await book({ status });
        expect((await submit(c, patient)).json().errorCode).toBe(
          "INTAKE_CLOSED",
        );
      },
    );

    it("only the patient fills it in; outsiders can do nothing", async () => {
      const c = await book();
      expect((await submit(c, doctor.user)).statusCode).toBe(403);
      for (const user of await outsiders()) {
        expect((await submit(c, user)).statusCode).toBe(403);
        expect((await read(c, user)).statusCode).toBe(403);
      }
      expect((await submit(c, patient, { symptoms: "" })).statusCode).toBe(400);
    });

    it("one that fails its integrity check is withheld and audited", async () => {
      const c = await book();
      for (const payload of [
        "plain text",
        encryptData("not json"),
        encryptData('{"symptoms":"x"}'),
      ]) {
        await prisma.consultationIntake.upsert({
          where: { consultationId: c.id },
          create: { consultationId: c.id, payload, submittedAt: new Date() },
          update: { payload },
        });
        const res = await read(c, doctor.user);
        expect(res.statusCode).toBe(409);
        expect(res.json().errorCode).toBe("RECORD_INTEGRITY_FAILURE");
        expect(res.body).not.toContain("plain text");
      }
      expect(
        await prisma.auditLog.count({
          where: {
            resourceId: c.id,
            action: "CONSULTATION_INTAKE_VIEWED",
            outcome: "FAILURE",
          },
        }),
      ).toBe(3);
    });
  });

  describe("a doctor's history with a patient (D11)", () => {
    const history = (user: User, patientId: string, query = "") =>
      api("GET", `/doctors/me/patients/${patientId}/history${query}`, user);

    it("has this doctor's consultations only, newest first, in pages", async () => {
      const person = await data.createPatient();
      const other = await data.createDoctor();
      const past = await book({
        patient: person,
        status: S.COMPLETED,
        startsInMinutes: -3000,
        notes: "old complaint",
      });
      const next = await book({ patient: person, startsInMinutes: 300 });
      const theirs = await book({
        patient: person,
        doctor: other,
        notes: "for the other doctor",
      });
      await book(); // someone else's visit with this doctor

      const res = await history(doctor.user, person.id);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.map((c: { id: string }) => c.id)).toEqual([
        next.id,
        past.id,
      ]);
      expect(res.json().data[1].notes).toBe("old complaint");
      expect(res.json().meta).toEqual({
        page: 1,
        limit: 20,
        total: 2,
        totalPages: 1,
      });
      expect(res.body).not.toContain(theirs.id);
      expect(res.body).not.toContain("for the other doctor");
      expect(res.body).not.toContain(person.email);

      const second = await history(doctor.user, person.id, "?page=2&limit=1");
      expect(second.json().data.map((c: { id: string }) => c.id)).toEqual([
        past.id,
      ]);
      const audits = await prisma.auditLog.findMany({
        where: { resourceId: person.id, action: "PATIENT_HISTORY_VIEWED" },
        orderBy: { timestamp: "asc" },
      });
      expect(audits.map((a) => [a.actorId, a.outcome])).toEqual([
        [doctor.user.id, "SUCCESS"],
        [doctor.user.id, "SUCCESS"],
      ]);
      expect(audits[0]!.metadata).toMatchObject({
        consultationIds: [next.id, past.id],
      });
    });

    it("404 for a patient they never saw, the same as for nobody", async () => {
      const stranger = await data.createPatient();
      const a = await history(doctor.user, stranger.id);
      const b = await history(doctor.user, randomUUID());
      expect([a.statusCode, b.statusCode]).toEqual([404, 404]);
      expect(a.json().errorCode).toBe(b.json().errorCode);
      expect(
        await prisma.auditLog.count({
          where: { resourceId: stranger.id, outcome: "FAILURE" },
        }),
      ).toBe(1);
    });

    it("doctors only", async () => {
      expect((await history(patient, patient.id)).statusCode).toBe(403);
      expect(
        (await history(await data.createAdmin(), patient.id)).statusCode,
      ).toBe(403);
    });
  });
});
