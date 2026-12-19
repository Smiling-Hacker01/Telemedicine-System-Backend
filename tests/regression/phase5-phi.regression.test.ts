/**
 * Phase 5 regression tests: PHI / PII exposure & integrity.
 */
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { ConsultationStatus } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { auditService } from "../../src/shared/security/audit.service.js";
import {
  authHeader,
  buildTestApp,
  CIPHERTEXT_PATTERN,
  collectKeys,
  knownBug,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

const PRIVATE_KEYS = [
  "email",
  "phone",
  "address",
  "dateOfBirth",
  "emergencyContact",
  "bloodGroup",
];

describe("Phase 5 — PHI / PII exposure & integrity", () => {
  let app: FastifyInstance;
  const data = new TestData();

  /** An IN_PROGRESS consultation with a prescription issued through the API. */
  async function consultationWithPrescription() {
    const { user: doctorUser, doctor } = await data.createDoctor();
    const patient = await data.createPatient();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const { consultation } = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      status: ConsultationStatus.IN_PROGRESS,
    });
    const issued = await app.inject({
      method: "POST",
      url: "/api/v1/prescriptions/",
      headers: authHeader(doctorUser),
      payload: {
        consultationId: consultation.id,
        diagnosis: "Seasonal allergic rhinitis",
        medications: [
          {
            name: "Haridra Khanda",
            dosage: "1 tsp",
            frequency: "Twice daily",
            durationDays: 14,
          },
        ],
        advice: "Avoid cold drinks",
      },
    });
    expect(issued.statusCode).toBe(201);
    return {
      doctorUser,
      doctor,
      patient,
      consultation,
      issued: issued.json().data.prescription,
    };
  }

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  knownBug(
    "QA-14a: the public doctor profile exposes no private contact or personal fields",
    async () => {
      const { doctor } = await data.createDoctor();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${doctor.id}`,
      });
      expect(res.statusCode).toBe(200);
      const keys = collectKeys(res.json());
      for (const k of PRIVATE_KEYS)
        expect(keys.has(k), `leaked key: ${k}`).toBe(false);
    },
  );

  knownBug(
    "QA-14b: an unverified doctor is not visible on the public profile endpoint",
    async () => {
      const { doctor } = await data.createDoctor({ verified: false });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${doctor.id}`,
      });
      expect(res.statusCode).toBe(404);
    },
  );

  knownBug(
    "QA-23: booking and consultation responses never contain prescription ciphertext",
    async () => {
      const { patient, consultation } = await consultationWithPrescription();
      for (const url of [
        `/api/v1/bookings/${consultation.id}`,
        `/api/v1/consultations/${consultation.id}`,
      ]) {
        const res = await app.inject({
          method: "GET",
          url,
          headers: authHeader(patient),
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).not.toMatch(CIPHERTEXT_PATTERN);
      }
    },
  );

  knownBug(
    "QA-32b: public search results do not include doctor email addresses",
    async () => {
      const specialty = `Spec${uniqueTag()}`;
      await data.createDoctor({ specialties: [specialty] });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/search/doctors?specialty=${specialty}`,
      });
      expect(res.json().data).toHaveLength(1);
      expect(collectKeys(res.json()).has("email")).toBe(false);
    },
  );

  knownBug(
    "QA-36: reading a prescription is recorded in the audit log",
    async () => {
      const { patient, consultation } = await consultationWithPrescription();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${consultation.id}`,
        headers: authHeader(patient),
      });
      expect(res.statusCode).toBe(200);
      const views = await prisma.auditLog.count({
        where: { actorId: patient.id, action: "PRESCRIPTION_VIEWED" },
      });
      expect(views).toBe(1);
    },
  );

  knownBug(
    "QA-37: prescription reads report a verified signature, and creation returns the version",
    async () => {
      const { patient, consultation, issued } =
        await consultationWithPrescription();
      expect(issued.version).toBe(1);
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/prescriptions/consultation/${consultation.id}`,
        headers: authHeader(patient),
      });
      expect(res.json().data.prescription.signatureValid).toBe(true);
    },
  );

  knownBug("QA-39: consultation notes are encrypted at rest", async () => {
    const { doctor } = await data.createDoctor();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const patient = await data.createPatient();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/bookings/",
      headers: authHeader(patient),
      payload: { slotId: slot.id, notes: "Persistent headache for two weeks" },
    });
    expect(res.statusCode).toBe(201);
    const stored = await prisma.consultation.findUniqueOrThrow({
      where: { id: res.json().data.consultation.id },
    });
    expect(stored.notes).toMatch(CIPHERTEXT_PATTERN);
  });

  knownBug(
    "QA-47a: audit metadata redacts sensitive keys at any nesting depth",
    async () => {
      const actor = await data.createPatient();
      await auditService.record({
        actorId: actor.id,
        action: "TEST_NESTED_REDACTION",
        resourceType: "Test",
        metadata: { outer: { password: "hunter2", list: [{ token: "abc" }] } },
      });
      const log = await prisma.auditLog.findFirstOrThrow({
        where: { actorId: actor.id, action: "TEST_NESTED_REDACTION" },
      });
      const json = JSON.stringify(log.metadata);
      expect(json).not.toContain("hunter2");
      expect(json).not.toContain("abc");
    },
  );
});
