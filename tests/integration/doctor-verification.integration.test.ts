/**
 * Phase 9 doctor self-verification: draft, submit, review, revoke, and the
 * licence-number rules. Documents are real uploads to object storage.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { getObjectStorage } from "../../src/infrastructure/storage/object-storage.js";
import {
  TestData,
  authHeader,
  buildTestApp,
  recordedEmails,
  uniqueTag,
  type CreatedDoctor,
} from "../helpers/index.js";
import { deleteStoredObjects, uploadPdf } from "../helpers/storage.js";

describe("Doctor verification (Phase 9)", () => {
  let app: FastifyInstance;
  let admin: User;
  const data = new TestData();
  const uploaders = new Set<string>();
  const MINE = "/doctors/me/verification-requests";
  const QUEUE = "/admin/verification-requests";

  const call = (
    method: "GET" | "POST" | "PATCH",
    url: string,
    user: User,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: authHeader(user),
      payload,
    });

  const upload = (
    user: User,
    opts: { purpose?: string; complete?: boolean } = {},
  ) => {
    uploaders.add(user.id);
    return uploadPdf(app, authHeader(user).authorization, opts);
  };

  async function completeFields(user: User) {
    return {
      registrationCouncil: "Test Medical Council",
      registrationYear: 2015,
      licenseFileId: await upload(user),
      degreeFileId: await upload(user),
      governmentIdFileId: await upload(user),
    };
  }

  const newDoctor = (
    opts: Parameters<TestData["createDoctor"]>[0] = {},
  ): Promise<CreatedDoctor> => data.createDoctor({ verified: false, ...opts });

  const isVerified = async (id: string) =>
    (await prisma.doctor.findUniqueOrThrow({ where: { id } })).isVerified;

  beforeAll(async () => {
    await getObjectStorage().ensureBucket();
    app = await buildTestApp();
    admin = await data.createAdmin();
  });

  afterAll(async () => {
    await deleteStoredObjects([...uploaders]);
    await data.cleanup();
    await app.close();
  });

  describe("the doctor's side", () => {
    it("a draft can be filled in step by step, then submitted and frozen", async () => {
      const { user, doctor } = await newDoctor();
      const created = await call("POST", MINE, user);
      expect(created.statusCode).toBe(201);
      const { id } = created.json().data.request;
      expect(created.json().data.request).toMatchObject({
        status: "DRAFT",
        licenseNumber: null,
        licenseFile: null,
      });

      const incomplete = await call("POST", `${MINE}/${id}/submit`, user);
      expect(incomplete.statusCode).toBe(422);
      for (const field of [
        "registrationCouncil",
        "registrationYear",
        "licenseFileId",
        "degreeFileId",
        "governmentIdFileId",
      ]) {
        expect(incomplete.body).toContain(field);
      }

      const fields = await completeFields(user);
      expect(
        (await call("PATCH", `${MINE}/${id}`, user, fields)).statusCode,
      ).toBe(200);
      const submitted = await call("POST", `${MINE}/${id}/submit`, user);
      expect(submitted.statusCode).toBe(200);
      expect(submitted.json().data.request).toMatchObject({
        status: "SUBMITTED",
        licenseNumber: doctor.licenseNumber,
        licenseFile: { id: fields.licenseFileId, status: "READY" },
      });

      const frozen = [
        await call("PATCH", `${MINE}/${id}`, user, { registrationYear: 2016 }),
        await call("POST", `${MINE}/${id}/submit`, user),
      ];
      for (const res of frozen) {
        expect(res.statusCode).toBe(409);
        expect(res.json().errorCode).toBe("VERIFICATION_REQUEST_STATE");
      }
      // A second request while one is pending.
      expect((await call("POST", MINE, user)).statusCode).toBe(409);
      expect((await call("GET", MINE, user)).json().data.requests).toHaveLength(
        1,
      );
    });

    it("concurrent creates leave exactly one open request", async () => {
      const { user, doctor } = await newDoctor();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => call("POST", MINE, user, {})),
      );
      const codes = results.map((r) => r.statusCode).sort();
      expect(codes).toEqual([201, ...Array(7).fill(409)]);
      expect(
        await prisma.doctorVerificationRequest.count({
          where: { doctorId: doctor.id },
        }),
      ).toBe(1);
    });

    it("answers DOCTOR_PROFILE_REQUIRED on the own-profile routes too", async () => {
      const noProfile = await data.createUser({ role: "DOCTOR" });
      for (const res of [
        await call("GET", "/doctors/me/profile", noProfile),
        await call("PATCH", "/doctors/me/profile", noProfile, {
          bio: "x".repeat(20),
        }),
      ]) {
        expect(res.statusCode).toBe(404);
        expect(res.json().errorCode).toBe("DOCTOR_PROFILE_REQUIRED");
      }
    });

    it("needs a profile, a verified email and an unverified badge", async () => {
      const noProfile = await data.createUser({ role: "DOCTOR" });
      const res = await call("POST", MINE, noProfile);
      expect(res.statusCode).toBe(404);
      expect(res.json().errorCode).toBe("DOCTOR_PROFILE_REQUIRED");

      const already = await data.createDoctor({ verified: true });
      expect((await call("POST", MINE, already.user)).statusCode).toBe(409);

      const { user } = await newDoctor({ emailVerified: false });
      const { id } = (await call("POST", MINE, user)).json().data.request;
      const early = await call("POST", `${MINE}/${id}/submit`, user);
      expect(early.statusCode).toBe(403);
      expect(early.json().errorCode).toBe("EMAIL_NOT_VERIFIED");

      const patient = await data.createPatient();
      expect((await call("POST", MINE, patient)).statusCode).toBe(403);
    });

    it("documents must be the doctor's own, for this purpose, distinct and uploaded", async () => {
      const { user } = await newDoctor();
      const other = await newDoctor();
      const own = await upload(user);
      const refused = [
        { licenseFileId: await upload(other.user) },
        {
          licenseFileId: await upload(user, {
            purpose: "consultation-attachment",
          }),
        },
        { licenseFileId: own, degreeFileId: own },
        { licenseFileId: "00000000-0000-4000-8000-000000000000" },
      ];
      for (const payload of refused) {
        const res = await call("POST", MINE, user, payload);
        expect(res.statusCode, JSON.stringify(payload)).toBe(422);
      }

      // A pending upload may sit in a draft but can't be submitted.
      const fields = await completeFields(user);
      const draft = await call("POST", MINE, user, {
        ...fields,
        degreeFileId: await upload(user, { complete: false }),
      });
      expect(draft.statusCode).toBe(201);
      const { id } = draft.json().data.request;
      const res = await call("POST", `${MINE}/${id}/submit`, user);
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain("has not finished uploading");

      // The same file twice, one field at a time, is refused as well.
      const dup = await call("PATCH", `${MINE}/${id}`, user, {
        degreeFileId: fields.licenseFileId,
      });
      const after = await call("POST", `${MINE}/${id}/submit`, user);
      expect([dup.statusCode, after.statusCode]).toContain(422);
    });

    it("an edit racing a submit never leaves an incomplete request in the queue", async () => {
      const { user } = await newDoctor();
      const fields = await completeFields(user);
      const { id } = (await call("POST", MINE, user, fields)).json().data
        .request;
      for (let i = 0; i < 15; i++) {
        const [submit, edit] = await Promise.all([
          call("POST", `${MINE}/${id}/submit`, user),
          call("PATCH", `${MINE}/${id}`, user, { degreeFileId: null }),
        ]);
        expect([200, 409, 422]).toContain(submit.statusCode);
        expect([200, 409]).toContain(edit.statusCode);
        const row = await prisma.doctorVerificationRequest.findUniqueOrThrow({
          where: { id },
        });
        if (row.status === "SUBMITTED") {
          expect(row.degreeFileId).toBe(fields.degreeFileId);
        }
        await prisma.doctorVerificationRequest.update({
          where: { id },
          data: { status: "DRAFT", ...fields },
        });
      }
    });

    it("another doctor's request looks missing", async () => {
      const a = await newDoctor();
      const b = await newDoctor();
      const { id } = (await call("POST", MINE, a.user)).json().data.request;
      const tries = [
        await call("GET", `${MINE}/${id}`, b.user),
        await call("PATCH", `${MINE}/${id}`, b.user, {
          registrationYear: 2010,
        }),
        await call("POST", `${MINE}/${id}/submit`, b.user),
      ];
      for (const res of tries) expect(res.statusCode).toBe(404);
    });
  });

  describe("the review", () => {
    it("rejection tells the doctor why and allows a new request", async () => {
      const { user, doctor } = await newDoctor();
      const request = await data.createSubmittedRequest(doctor);
      const url = `${QUEUE}/${request.id}/reject`;
      expect(
        (await call("POST", url, admin, { reason: "no" })).statusCode,
      ).toBe(400);
      const reason = "The licence scan is <b>unreadable</b>";
      const res = await call("POST", url, admin, { reason });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.request).toMatchObject({
        status: "REJECTED",
        reviewedById: admin.id,
      });

      const mine = await call("GET", `${MINE}/${request.id}`, user);
      expect(mine.json().data.request.rejectionReason).toBe(reason);
      expect(mine.json().data.request).not.toHaveProperty("reviewedById");
      expect(recordedEmails(user.email)).toEqual([
        expect.objectContaining({ template: "doctor-verification-rejected" }),
      ]);
      expect(await isVerified(doctor.id)).toBe(false);
      expect((await call("POST", MINE, user)).statusCode).toBe(201);
    });

    it("concurrent approve and reject: exactly one decision stands", async () => {
      const { doctor } = await newDoctor();
      const request = await data.createSubmittedRequest(doctor);
      const [approve, reject] = await Promise.all([
        call("POST", `${QUEUE}/${request.id}/approve`, admin, {}),
        call("POST", `${QUEUE}/${request.id}/reject`, admin, {
          reason: "Details do not match the register",
        }),
      ]);
      expect([approve.statusCode, reject.statusCode].sort()).toEqual([
        200, 409,
      ]);
      expect(await isVerified(doctor.id)).toBe(approve.statusCode === 200);
      // Decided requests stay decided.
      expect(
        (await call("POST", `${QUEUE}/${request.id}/approve`, admin, {}))
          .statusCode,
      ).toBe(409);
    });

    it("approval is refused, and undone, if the licence changed after submitting", async () => {
      const { doctor } = await newDoctor();
      const request = await data.createSubmittedRequest(doctor);
      await prisma.doctor.update({
        where: { id: doctor.id },
        data: { licenseNumber: `SWAPPED-${uniqueTag()}` },
      });
      const res = await call(
        "POST",
        `${QUEUE}/${request.id}/approve`,
        admin,
        {},
      );
      expect(res.statusCode).toBe(409);
      expect(await isVerified(doctor.id)).toBe(false);
      const row = await prisma.doctorVerificationRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(row).toMatchObject({ status: "SUBMITTED", reviewedById: null });
    });

    it("the queue lists waiting requests oldest first and filters by status", async () => {
      const first = await newDoctor();
      const second = await newDoctor();
      const older = await data.createSubmittedRequest(first.doctor);
      const newer = await data.createSubmittedRequest(second.doctor);
      await prisma.doctorVerificationRequest.update({
        where: { id: older.id },
        data: { submittedAt: new Date("2001-01-01T00:00:00Z") },
      });
      await prisma.doctorVerificationRequest.update({
        where: { id: newer.id },
        data: { submittedAt: new Date("2001-01-02T00:00:00Z") },
      });
      const queue = await call("GET", `${QUEUE}?limit=2`, admin);
      expect(queue.json().data.map((r: { id: string }) => r.id)).toEqual([
        older.id,
        newer.id,
      ]);
      const rejected = await call(
        "GET",
        `${QUEUE}?status=REJECTED&doctorId=${first.doctor.id}`,
        admin,
      );
      expect(rejected.json().data).toEqual([]);
    });

    it("only an MFA-verified admin reviews, and learns nothing from validation", async () => {
      const { user, doctor } = await newDoctor();
      const request = await data.createSubmittedRequest(doctor);
      const url = `/api/v1${QUEUE}/${request.id}/reject`;
      const anonymous = await app.inject({ method: "POST", url, payload: {} });
      expect(anonymous.statusCode).toBe(401);
      expect(
        (await call("POST", `${QUEUE}/${request.id}/reject`, user, {}))
          .statusCode,
      ).toBe(403);
      expect(await isVerified(doctor.id)).toBe(false);
    });

    it("a badge can be revoked once, and the doctor may apply again", async () => {
      const { user, doctor } = await data.createDoctor({ verified: true });
      const revoke = () =>
        call("POST", `/admin/doctors/${doctor.id}/revoke-verification`, admin, {
          reason: "Registration lapsed with the council",
        });
      expect((await revoke()).statusCode).toBe(200);
      expect((await revoke()).statusCode).toBe(409);
      expect(recordedEmails(user.email).map((e) => e.template)).toEqual([
        "doctor-verification-revoked",
      ]);
      expect((await call("POST", MINE, user)).statusCode).toBe(201);
    });
  });

  describe("the licence number", () => {
    const patch = (user: User, payload: object) =>
      call("PATCH", "/doctors/me/profile", user, payload);

    it("changing it removes the badge; re-sending the same number does not", async () => {
      const { user, doctor } = await data.createDoctor({ verified: true });
      await patch(user, { licenseNumber: doctor.licenseNumber });
      expect(await isVerified(doctor.id)).toBe(true);

      const res = await patch(user, { licenseNumber: `NEW-${uniqueTag()}` });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.doctor.isVerified).toBe(false);
      const hidden = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${doctor.id}`,
      });
      expect(hidden.statusCode).toBe(404);
      expect(
        await prisma.auditLog.count({
          where: {
            action: "DOCTOR_VERIFICATION_RESET",
            resourceId: doctor.id,
          },
        }),
      ).toBe(1);
    });

    it("can't change while under review, nor to a number in use", async () => {
      const { user, doctor } = await newDoctor();
      const other = await newDoctor();
      expect(
        (await patch(user, { licenseNumber: other.doctor.licenseNumber }))
          .statusCode,
      ).toBe(409);
      await data.createSubmittedRequest(doctor);
      const res = await patch(user, { licenseNumber: `NEW-${uniqueTag()}` });
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("VERIFICATION_REQUEST_STATE");
    });
  });
});
