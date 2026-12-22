/**
 * Phase 5 integration: DTOs (QA-14, 23, 32), audit of reads and changes
 * (QA-36), prescription integrity (QA-37), encrypted notes and the clinical
 * notes endpoint (QA-39), and the response-schema guard.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { AuditOutcome, ConsultationStatus, type User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { encryptData } from "../../src/shared/security/crypto.js";
import { signPrescription } from "../../src/modules/prescriptions/prescription-signature.js";
import { encryptConsultationNotes } from "../../src/modules/consultations/notes-migration.js";
import {
  authHeader,
  buildTestApp,
  CIPHERTEXT_PATTERN,
  collectKeys,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

const HOUR = 60 * 60 * 1000;

describe("Phase 5 — PHI protection", () => {
  let app: FastifyInstance;
  const data = new TestData();

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  async function consultation(
    status: ConsultationStatus = ConsultationStatus.IN_PROGRESS,
    extra: {
      notes?: string;
      clinicalNotes?: string;
      actualEndTime?: Date;
    } = {},
  ) {
    const { user: doctorUser, doctor } = await data.createDoctor();
    const patient = await data.createPatient();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const { consultation, payment } = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      status,
      ...extra,
    });
    return { doctorUser, doctor, patient, slot, consultation, payment };
  }

  async function issue(doctorUser: User, consultationId: string) {
    return app.inject({
      method: "POST",
      url: "/api/v1/prescriptions/",
      headers: authHeader(doctorUser),
      payload: {
        consultationId,
        diagnosis: "Seasonal allergic rhinitis",
        medications: [
          {
            name: "Haridra Khanda",
            dosage: "1 tsp",
            frequency: "Twice daily",
            durationDays: 14,
            instructions: "After food",
          },
        ],
        advice: "Avoid cold drinks",
      },
    });
  }

  const auditRows = (where: {
    action: string;
    resourceId?: string;
    actorId?: string;
  }) => prisma.auditLog.findMany({ where, orderBy: { timestamp: "asc" } });

  describe("doctor profiles (QA-14)", () => {
    it("the public profile has exactly the public fields", async () => {
      const { doctor } = await data.createDoctor({ bio: "Ayurveda" });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${doctor.id}`,
      });
      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json().data.doctor).sort()).toEqual(
        [
          "bio",
          "consultationFee",
          "experienceYears",
          "firstName",
          "id",
          "isVerified",
          "lastName",
          "rating",
          "specialties",
          "totalReviews",
        ].sort(),
      );
      expect(res.json().data.doctor.consultationFee).toBe("500.00");
    });

    it("an unverified doctor is a 404 exactly like an unknown id", async () => {
      const { doctor } = await data.createDoctor({ verified: false });
      const hidden = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${doctor.id}`,
      });
      const unknown = await app.inject({
        method: "GET",
        url: "/api/v1/doctors/00000000-0000-4000-8000-000000000000",
      });
      expect(hidden.statusCode).toBe(404);
      expect(unknown.statusCode).toBe(404);
      expect(hidden.json().errorCode).toBe(unknown.json().errorCode);
    });

    it("an unverified doctor still reads their own profile, with the licence", async () => {
      const { user, doctor } = await data.createDoctor({ verified: false });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/doctors/me/profile",
        headers: authHeader(user),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.doctor).toMatchObject({
        id: doctor.id,
        licenseNumber: doctor.licenseNumber,
        isVerified: false,
      });
      expect(res.json().data.doctor).not.toHaveProperty("email");
    });

    it("an admin sees any doctor with the account email; others cannot", async () => {
      const { user, doctor } = await data.createDoctor({ verified: false });
      const admin = await data.createAdmin();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/admin/doctors/${doctor.id}`,
        headers: authHeader(admin),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.doctor).toMatchObject({
        id: doctor.id,
        email: user.email,
        isVerified: false,
      });

      const patient = await data.createPatient();
      const denied = await app.inject({
        method: "GET",
        url: `/api/v1/admin/doctors/${doctor.id}`,
        headers: authHeader(patient),
      });
      expect(denied.statusCode).toBe(403);

      const noMfa = await app.inject({
        method: "GET",
        url: `/api/v1/admin/doctors/${doctor.id}`,
        headers: authHeader(admin, { mfaVerified: false }),
      });
      expect(noMfa.statusCode).toBe(403);
    });

    it("revoking a badge returns the admin view and audits with the request's correlation id", async () => {
      const { doctor } = await data.createDoctor({ verified: true });
      const admin = await data.createAdmin();
      const correlationId = `corr-${uniqueTag()}`;
      const reason = "Registration lapsed with the council";
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/admin/doctors/${doctor.id}/revoke-verification`,
        headers: { ...authHeader(admin), "x-correlation-id": correlationId },
        payload: { reason },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.doctor).toMatchObject({
        id: doctor.id,
        isVerified: false,
      });
      expect(res.json().data.doctor.email).toEqual(expect.any(String));
      const rows = await auditRows({
        action: "DOCTOR_VERIFICATION_REVOKED",
        resourceId: doctor.id,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: admin.id, correlationId });
      expect(rows[0]!.metadata).toEqual({ reason });
    });

    it("a profile update is audited once, with only the fields that changed", async () => {
      const { user, doctor } = await data.createDoctor({ bio: "Old bio" });
      const res = await app.inject({
        method: "PATCH",
        url: "/api/v1/doctors/me/profile",
        headers: authHeader(user),
        payload: {
          bio: "New bio",
          experienceYears: doctor.experienceYears,
          consultationFee: 650,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.doctor).toMatchObject({
        bio: "New bio",
        consultationFee: "650.00",
      });
      const rows = await auditRows({
        action: "DOCTOR_PROFILE_UPDATED",
        resourceId: doctor.id,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.metadata).toEqual({
        changedFields: ["consultationFee", "bio"],
      });
    });
  });

  describe("consultation responses (QA-23)", () => {
    it("never embed the prescription; hasPrescription says whether one exists", async () => {
      const { doctorUser, patient, consultation: c } = await consultation();
      const before = await app.inject({
        method: "GET",
        url: `/api/v1/consultations/${c.id}`,
        headers: authHeader(patient),
      });
      expect(before.json().data.consultation.hasPrescription).toBe(false);

      expect((await issue(doctorUser, c.id)).statusCode).toBe(201);

      for (const url of [
        `/api/v1/consultations/${c.id}`,
        `/api/v1/bookings/${c.id}`,
      ]) {
        const res = await app.inject({
          method: "GET",
          url,
          headers: authHeader(patient),
        });
        expect(res.statusCode).toBe(200);
        const body = res.json().data.consultation;
        expect(body.hasPrescription).toBe(true);
        expect(body).not.toHaveProperty("prescription");
        expect(res.body).not.toMatch(CIPHERTEXT_PATTERN);
        expect(res.body).not.toContain("Seasonal allergic rhinitis");
      }
    });

    it("show the other party as a summary only: no email or contact data", async () => {
      const { doctorUser, patient, consultation: c } = await consultation();
      const asPatient = await app.inject({
        method: "GET",
        url: `/api/v1/bookings/${c.id}`,
        headers: authHeader(patient),
      });
      const asDoctor = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings",
        headers: authHeader(doctorUser),
      });
      for (const res of [asPatient, asDoctor]) {
        expect(res.statusCode).toBe(200);
        const keys = collectKeys(res.json());
        for (const k of ["email", "phone", "passwordHash", "licenseNumber"]) {
          expect(keys.has(k), k).toBe(false);
        }
      }
      expect(asPatient.json().data.consultation.patient).toEqual({
        id: patient.id,
        firstName: "Test",
        lastName: expect.any(String),
      });
      expect(asDoctor.json().data[0].patient.id).toBe(patient.id);
    });

    it("a new booking's reply includes its payment and no internal columns", async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const patient = await data.createPatient();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/bookings/",
        headers: authHeader(patient),
        payload: { slotId: slot.id },
      });
      expect(res.statusCode).toBe(201);
      const c = res.json().data.consultation;
      expect(c.payment).toMatchObject({
        status: "INITIATED",
        amount: "500.00",
        currency: "INR",
      });
      expect(c).not.toHaveProperty("activeSlotId");
      expect(c.hasPrescription).toBe(false);
      expect(c.notes).toBeNull();
    });
  });

  describe("audit of reads (QA-36)", () => {
    it("each consultation read writes one CONSULTATION_VIEWED row; a refused read writes a FAILURE", async () => {
      const { patient, consultation: c } = await consultation();
      const correlationId = `corr-${uniqueTag()}`;
      const ok = await app.inject({
        method: "GET",
        url: `/api/v1/consultations/${c.id}`,
        headers: { ...authHeader(patient), "x-correlation-id": correlationId },
      });
      expect(ok.statusCode).toBe(200);

      const stranger = await data.createPatient();
      const denied = await app.inject({
        method: "GET",
        url: `/api/v1/bookings/${c.id}`,
        headers: authHeader(stranger),
      });
      expect(denied.statusCode).toBe(403);

      const rows = await auditRows({
        action: "CONSULTATION_VIEWED",
        resourceId: c.id,
      });
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        actorId: patient.id,
        outcome: AuditOutcome.SUCCESS,
        correlationId,
        metadata: { via: "consultations" },
      });
      expect(rows[1]).toMatchObject({
        actorId: stranger.id,
        outcome: AuditOutcome.FAILURE,
        metadata: { via: "bookings" },
      });
    });

    it("a refused prescription read is audited as a FAILURE", async () => {
      const { doctorUser, consultation: c } = await consultation();
      expect((await issue(doctorUser, c.id)).statusCode).toBe(201);
      const { user: otherDoctor } = await data.createDoctor();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${c.id}`,
        headers: authHeader(otherDoctor),
      });
      expect(res.statusCode).toBe(403);
      const rows = await auditRows({
        action: "PRESCRIPTION_VIEWED",
        actorId: otherDoctor.id,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outcome).toBe(AuditOutcome.FAILURE);
    });

    it("cancelling a slot and initiating a payment carry the correlation id", async () => {
      const { user: doctorUser, doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const corrSlot = `corr-${uniqueTag()}`;
      const cancel = await app.inject({
        method: "DELETE",
        url: `/api/v1/availability/${slot.id}`,
        headers: { ...authHeader(doctorUser), "x-correlation-id": corrSlot },
      });
      expect(cancel.statusCode).toBe(200);
      expect(
        await auditRows({
          action: "AVAILABILITY_SLOT_CANCELLED",
          resourceId: slot.id,
        }),
      ).toEqual([expect.objectContaining({ correlationId: corrSlot })]);

      const {
        patient,
        payment,
        consultation: c,
      } = await consultation(ConsultationStatus.PENDING_PAYMENT);
      const corrPay = `corr-${uniqueTag()}`;
      const pay = await app.inject({
        method: "POST",
        url: "/api/v1/payments/initiate",
        headers: { ...authHeader(patient), "x-correlation-id": corrPay },
        payload: { consultationId: c.id },
      });
      expect(pay.statusCode).toBe(200);
      expect(
        await auditRows({
          action: "PAYMENT_INITIATED",
          resourceId: payment.id,
        }),
      ).toEqual([expect.objectContaining({ correlationId: corrPay })]);
    });
  });

  describe("prescription integrity (QA-37)", () => {
    it("creation returns the version and a verified signature; the raw signature stays server-side", async () => {
      const { doctorUser, consultation: c } = await consultation();
      const res = await issue(doctorUser, c.id);
      expect(res.statusCode).toBe(201);
      expect(res.json().data.prescription).toMatchObject({
        version: 1,
        signatureVersion: 2,
        signatureValid: true,
        advice: "Avoid cold drinks",
      });
      expect(res.json().data.prescription).not.toHaveProperty(
        "digitalSignature",
      );
      const row = await prisma.prescription.findFirstOrThrow({
        where: { consultationId: c.id },
      });
      expect(row.signatureVersion).toBe(2);
      expect(row.digitalSignature).toMatch(/^[0-9a-f]{64}$/);
    });

    it("tampered ciphertext is withheld with 409 and audited, never a 500", async () => {
      const { doctorUser, patient, consultation: c } = await consultation();
      expect((await issue(doctorUser, c.id)).statusCode).toBe(201);
      const row = await prisma.prescription.findFirstOrThrow({
        where: { consultationId: c.id },
      });
      const last = row.diagnosis.slice(-1) === "0" ? "1" : "0";
      await prisma.prescription.update({
        where: { id: row.id },
        data: { diagnosis: row.diagnosis.slice(0, -1) + last },
      });

      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${c.id}`,
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("PRESCRIPTION_INTEGRITY_FAILURE");
      expect(res.body).not.toContain("Seasonal");
      const rows = await auditRows({
        action: "PRESCRIPTION_INTEGRITY_FAILURE",
        resourceId: row.id,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorId: patient.id,
        outcome: AuditOutcome.FAILURE,
      });
    });

    it("re-encrypted different advice decrypts but reads as signatureValid=false, and is flagged", async () => {
      const { doctorUser, patient, consultation: c } = await consultation();
      expect((await issue(doctorUser, c.id)).statusCode).toBe(201);
      const row = await prisma.prescription.update({
        where: { consultationId_version: { consultationId: c.id, version: 1 } },
        data: { advice: encryptData("Drink cold drinks") },
      });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${c.id}`,
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.prescription).toMatchObject({
        advice: "Drink cold drinks",
        signatureValid: false,
      });
      expect(
        await auditRows({
          action: "PRESCRIPTION_SIGNATURE_INVALID",
          resourceId: row.id,
        }),
      ).toHaveLength(1);
      expect(
        await auditRows({ action: "PRESCRIPTION_VIEWED", resourceId: row.id }),
      ).toEqual([
        expect.objectContaining({
          outcome: AuditOutcome.SUCCESS,
          metadata: { consultationId: c.id, signatureValid: false },
        }),
      ]);
    });

    it("a prescription signed under the retired v1 scheme reads as unverified", async () => {
      const { doctorUser, patient, consultation: c } = await consultation();
      expect((await issue(doctorUser, c.id)).statusCode).toBe(201);
      await prisma.prescription.update({
        where: { consultationId_version: { consultationId: c.id, version: 1 } },
        data: { signatureVersion: 1 },
      });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${c.id}`,
        headers: authHeader(patient),
      });
      expect(res.json().data.prescription.signatureValid).toBe(false);
    });

    it("a record signed the way the seed signs it verifies", async () => {
      const {
        doctor,
        patient,
        consultation: c,
      } = await consultation(ConsultationStatus.COMPLETED);
      const medications = [
        {
          name: "Triphala",
          dosage: "2 tablets",
          frequency: "Nightly",
          durationDays: 21,
        },
      ];
      const { signature, signatureVersion } = signPrescription({
        doctorId: doctor.id,
        licenseNumber: doctor.licenseNumber,
        consultationId: c.id,
        patientId: patient.id,
        diagnosis: "Agni Mandya",
        medications,
        advice: null,
        version: 1,
      });
      await prisma.prescription.create({
        data: {
          consultationId: c.id,
          doctorId: doctor.id,
          patientId: patient.id,
          diagnosis: encryptData("Agni Mandya"),
          medications: encryptData(JSON.stringify(medications)),
          advice: null,
          digitalSignature: signature,
          signatureVersion,
          doctorName: "Doc Test",
          licenseNumber: doctor.licenseNumber,
        },
      });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${c.id}`,
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.prescription).toMatchObject({
        diagnosis: "Agni Mandya",
        advice: null,
        signatureValid: true,
      });
    });

    it("two concurrent issues for one consultation: one 201, one 409", async () => {
      const { doctorUser, consultation: c } = await consultation();
      const results = await Promise.all([
        issue(doctorUser, c.id),
        issue(doctorUser, c.id),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(
        await prisma.prescription.count({ where: { consultationId: c.id } }),
      ).toBe(1);
    });
  });

  describe("doctor profile edge cases", () => {
    it("creating a profile returns the own view, is audited, and is refused twice or with a taken licence", async () => {
      const doctorUser = await data.createUser({ role: "DOCTOR" });
      const licenseNumber = `LIC-NEW-${uniqueTag()}`;
      const payload = {
        licenseNumber,
        specialties: ["Ayurveda"],
        experienceYears: 3,
        consultationFee: 400,
      };
      const correlationId = `corr-${uniqueTag()}`;
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/doctors/profile",
        headers: {
          ...authHeader(doctorUser),
          "x-correlation-id": correlationId,
        },
        payload,
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().data.doctor).toMatchObject({
        licenseNumber,
        consultationFee: "400.00",
        isVerified: false,
      });
      expect(created.json().data.doctor).not.toHaveProperty("email");
      expect(
        await auditRows({
          action: "DOCTOR_PROFILE_CREATED",
          actorId: doctorUser.id,
        }),
      ).toEqual([expect.objectContaining({ correlationId })]);

      const again = await app.inject({
        method: "POST",
        url: "/api/v1/doctors/profile",
        headers: authHeader(doctorUser),
        payload,
      });
      expect(again.statusCode).toBe(409);

      const other = await data.createUser({ role: "DOCTOR" });
      const taken = await app.inject({
        method: "POST",
        url: "/api/v1/doctors/profile",
        headers: authHeader(other),
        payload,
      });
      expect(taken.statusCode).toBe(409);
    });

    it("a doctor account without a profile gets 404 on its own profile", async () => {
      const doctorUser = await data.createUser({ role: "DOCTOR" });
      for (const method of ["GET", "PATCH"] as const) {
        const res = await app.inject({
          method,
          url: "/api/v1/doctors/me/profile",
          headers: authHeader(doctorUser),
          ...(method === "PATCH" ? { payload: { bio: "x" } } : {}),
        });
        expect(res.statusCode, method).toBe(404);
      }
    });

    it("unknown doctor ids are 404 for an admin too", async () => {
      const admin = await data.createAdmin();
      const unknown = "00000000-0000-4000-8000-000000000000";
      const view = await app.inject({
        method: "GET",
        url: `/api/v1/admin/doctors/${unknown}`,
        headers: authHeader(admin),
      });
      const verify = await app.inject({
        method: "POST",
        url: `/api/v1/admin/doctors/${unknown}/revoke-verification`,
        headers: authHeader(admin),
        payload: { reason: "Testing an unknown doctor id" },
      });
      expect(view.statusCode).toBe(404);
      expect(verify.statusCode).toBe(404);
    });

    it("changedFields lists specialties and experience when they change, and nothing for a no-op", async () => {
      const { user, doctor } = await data.createDoctor({
        specialties: ["Ayurveda"],
        experienceYears: 5,
        fee: 500,
        bio: "Same",
      });
      const patch = (payload: object) =>
        app.inject({
          method: "PATCH",
          url: "/api/v1/doctors/me/profile",
          headers: authHeader(user),
          payload,
        });
      expect(
        (await patch({ specialties: ["Ayurveda", "Yoga"], experienceYears: 6 }))
          .statusCode,
      ).toBe(200);
      expect(
        (
          await patch({
            specialties: ["Ayurveda", "Yoga"],
            experienceYears: 6,
            consultationFee: 500,
            bio: "Same",
          })
        ).statusCode,
      ).toBe(200);
      const rows = await auditRows({
        action: "DOCTOR_PROFILE_UPDATED",
        resourceId: doctor.id,
      });
      expect(rows.map((r) => r.metadata)).toEqual([
        { changedFields: ["specialties", "experienceYears"] },
        { changedFields: [] },
      ]);
    });
  });

  describe("prescription issue and read refusals", () => {
    it("unknown consultation, another doctor, wrong state and a second issue are refused", async () => {
      const { doctorUser, consultation: c } = await consultation();
      const unknown = await issue(
        doctorUser,
        "00000000-0000-4000-8000-000000000000",
      );
      expect(unknown.statusCode).toBe(404);

      const { user: otherDoctor } = await data.createDoctor();
      expect((await issue(otherDoctor, c.id)).statusCode).toBe(403);

      const scheduled = await consultation(ConsultationStatus.SCHEDULED);
      expect(
        (await issue(scheduled.doctorUser, scheduled.consultation.id))
          .statusCode,
      ).toBe(400);

      expect((await issue(doctorUser, c.id)).statusCode).toBe(201);
      const second = await issue(doctorUser, c.id);
      expect(second.statusCode).toBe(409);
      expect(second.json().errorCode).toBe("CONFLICT");
    });

    it("reading a prescription that does not exist is a 404", async () => {
      const { patient, consultation: c } = await consultation();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${c.id}`,
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe("consultation notes (QA-39, decision D7)", () => {
    const patchNotes = (user: User, id: string, clinicalNotes: unknown) =>
      app.inject({
        method: "PATCH",
        url: `/api/v1/consultations/${id}/notes`,
        headers: authHeader(user),
        payload: { clinicalNotes },
      });

    it("booking notes are ciphertext at rest and plaintext to the patient, the doctor and an admin", async () => {
      const { doctor, user: doctorUser } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const patient = await data.createPatient();
      const admin = await data.createAdmin();
      const booked = await app.inject({
        method: "POST",
        url: "/api/v1/bookings/",
        headers: authHeader(patient),
        payload: { slotId: slot.id, notes: "Headache for two weeks" },
      });
      expect(booked.statusCode).toBe(201);
      const id = booked.json().data.consultation.id;
      expect(booked.json().data.consultation.notes).toBe(
        "Headache for two weeks",
      );
      const stored = await prisma.consultation.findUniqueOrThrow({
        where: { id },
      });
      expect(stored.notes).toMatch(CIPHERTEXT_PATTERN);
      expect(stored.notes).not.toContain("Headache");

      for (const user of [patient, doctorUser, admin]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/v1/consultations/${id}`,
          headers: authHeader(user),
        });
        expect(res.statusCode, user.role).toBe(200);
        expect(res.json().data.consultation.notes).toBe(
          "Headache for two weeks",
        );
      }
    });

    it("the assigned doctor writes clinical notes while IN_PROGRESS; they are encrypted and do not replace the booking notes", async () => {
      const {
        doctorUser,
        patient,
        consultation: c,
      } = await consultation(ConsultationStatus.IN_PROGRESS, {
        notes: "Reason for visit",
      });
      const res = await patchNotes(
        doctorUser,
        c.id,
        "Pitta imbalance; review in 2 weeks",
      );
      expect(res.statusCode).toBe(200);
      expect(res.json().data.consultation).toMatchObject({
        notes: "Reason for visit",
        clinicalNotes: "Pitta imbalance; review in 2 weeks",
      });
      expect(res.json().data.consultation.clinicalNotesUpdatedAt).toEqual(
        expect.any(String),
      );

      const stored = await prisma.consultation.findUniqueOrThrow({
        where: { id: c.id },
      });
      expect(stored.clinicalNotes).toMatch(CIPHERTEXT_PATTERN);

      const asPatient = await app.inject({
        method: "GET",
        url: `/api/v1/bookings/${c.id}`,
        headers: authHeader(patient),
      });
      expect(asPatient.json().data.consultation.clinicalNotes).toBe(
        "Pitta imbalance; review in 2 weeks",
      );

      const rows = await auditRows({
        action: "CONSULTATION_NOTES_UPDATED",
        resourceId: c.id,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.metadata).toEqual({
        status: "IN_PROGRESS",
        length: 34,
        replaced: false,
      });
      expect(JSON.stringify(rows[0])).not.toContain("Pitta");
    });

    it("another doctor, the patient and an admin are refused; the refusal is audited", async () => {
      const { patient, consultation: c } = await consultation();
      const { user: otherDoctor } = await data.createDoctor();
      const admin = await data.createAdmin();
      for (const user of [otherDoctor, patient, admin]) {
        const res = await patchNotes(user, c.id, "Not allowed");
        expect(res.statusCode, user.role).toBe(403);
      }
      const rows = await auditRows({
        action: "CONSULTATION_NOTES_UPDATED",
        resourceId: c.id,
      });
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.outcome === AuditOutcome.FAILURE)).toBe(true);
      const stored = await prisma.consultation.findUniqueOrThrow({
        where: { id: c.id },
      });
      expect(stored.clinicalNotes).toBeNull();
    });

    it("COMPLETED is editable for 24 hours, then locked", async () => {
      const recent = await consultation(ConsultationStatus.COMPLETED, {
        actualEndTime: new Date(Date.now() - 23 * HOUR),
      });
      expect(
        (await patchNotes(recent.doctorUser, recent.consultation.id, "Amended"))
          .statusCode,
      ).toBe(200);

      const old = await consultation(ConsultationStatus.COMPLETED, {
        actualEndTime: new Date(Date.now() - 25 * HOUR),
      });
      const res = await patchNotes(old.doctorUser, old.consultation.id, "Late");
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("CONSULTATION_NOTES_LOCKED");
    });

    it.each([
      ConsultationStatus.PENDING_PAYMENT,
      ConsultationStatus.SCHEDULED,
      ConsultationStatus.CANCELLED,
      ConsultationStatus.NO_SHOW,
    ])("%s is locked", async (status) => {
      const { doctorUser, consultation: c } = await consultation(status);
      const res = await patchNotes(doctorUser, c.id, "Too early or too late");
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("CONSULTATION_NOTES_LOCKED");
    });

    it("validates the body: empty, too long, wrong type and extra keys are 400", async () => {
      const { doctorUser, consultation: c } = await consultation();
      for (const payload of [
        { clinicalNotes: "" },
        { clinicalNotes: "x".repeat(5001) },
        { clinicalNotes: 42 },
        { clinicalNotes: "ok", notes: "smuggled" },
        {},
      ]) {
        const res = await app.inject({
          method: "PATCH",
          url: `/api/v1/consultations/${c.id}/notes`,
          headers: authHeader(doctorUser),
          payload,
        });
        expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      }
      const missing = await patchNotes(
        doctorUser,
        "00000000-0000-4000-8000-000000000000",
        "x",
      );
      expect(missing.statusCode).toBe(404);
    });

    it("the status endpoint no longer accepts notes", async () => {
      const { doctorUser, consultation: c } = await consultation();
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/consultations/${c.id}/status`,
        headers: authHeader(doctorUser),
        payload: { status: "COMPLETED", notes: "Should be rejected" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("plaintext written before encryption is withheld until the migration runs; the migration is idempotent", async () => {
      const { patient, consultation: a } = await consultation(
        ConsultationStatus.SCHEDULED,
      );
      const { consultation: b } = await consultation(
        ConsultationStatus.SCHEDULED,
        { notes: "Already sealed" },
      );
      await prisma.consultation.update({
        where: { id: a.id },
        data: { notes: "Legacy plaintext", clinicalNotes: "Legacy clinical" },
      });
      const sealedB = (
        await prisma.consultation.findUniqueOrThrow({ where: { id: b.id } })
      ).notes;

      const before = await app.inject({
        method: "GET",
        url: `/api/v1/consultations/${a.id}`,
        headers: authHeader(patient),
      });
      expect(before.json().data.consultation.notes).toBeNull();
      expect(before.body).not.toContain("Legacy");

      const first = await encryptConsultationNotes({ batchSize: 2 });
      expect(first.encrypted).toBeGreaterThanOrEqual(1);
      const rowA = await prisma.consultation.findUniqueOrThrow({
        where: { id: a.id },
      });
      expect(rowA.notes).toMatch(CIPHERTEXT_PATTERN);
      expect(rowA.clinicalNotes).toMatch(CIPHERTEXT_PATTERN);
      expect(
        (await prisma.consultation.findUniqueOrThrow({ where: { id: b.id } }))
          .notes,
      ).toBe(sealedB);

      const second = await encryptConsultationNotes({ batchSize: 2 });
      expect(second.encrypted).toBe(0);
      expect(
        (await prisma.consultation.findUniqueOrThrow({ where: { id: a.id } }))
          .notes,
      ).toBe(rowA.notes);

      const after = await app.inject({
        method: "GET",
        url: `/api/v1/consultations/${a.id}`,
        headers: authHeader(patient),
      });
      expect(after.json().data.consultation).toMatchObject({
        notes: "Legacy plaintext",
        clinicalNotes: "Legacy clinical",
      });
    });
  });

  describe("response schemas", () => {
    // Relays the webhook route's reply unchanged (and exists only in sandbox mode).
    const EXEMPT = new Set(["POST /api/v1/payments/sandbox/:id/complete"]);

    it("every API route declares the schema of its success reply", () => {
      const missing = app.routeTable
        .filter((r) => r.url.startsWith("/api/v1"))
        .filter((r) => !EXEMPT.has(`${r.method} ${r.url}`))
        .filter((r) => !r.responseSchemas.some((s) => /^2\d\d$/.test(s)))
        .map((r) => `${r.method} ${r.url}`);
      expect(missing).toEqual([]);
    });
  });
});
