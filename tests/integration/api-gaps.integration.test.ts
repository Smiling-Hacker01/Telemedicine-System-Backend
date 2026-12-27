/**
 * Routes and fields added so the web app no longer works around missing
 * answers: a doctor's own slots whatever their verification state, a
 * patient's review of one consultation, and where an admin-listed payment's
 * money is. Run against the real Postgres test database.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  DisputeStatus,
  PaymentStatus,
  RefundCause,
  RefundStatus,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { authHeader, buildTestApp, TestData } from "../helpers/index.js";

describe("API gaps closed", () => {
  let app: FastifyInstance;
  const data = new TestData();
  type U = Parameters<typeof authHeader>[0];
  const get = (user: U, url: string) =>
    app.inject({
      method: "GET",
      url: `/api/v1${url}`,
      headers: authHeader(user),
    });

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  describe("GET /availability/mine", () => {
    it("lists an unverified doctor's own slots, which the public list hides", async () => {
      const { user, doctor } = await data.createDoctor({ verified: false });
      const slot = await data.createSlot({ doctorId: doctor.id });

      const publicList = await get(user, `/availability?doctorId=${doctor.id}`);
      expect(publicList.statusCode).toBe(200);
      expect(publicList.json().data).toEqual([]);

      const mine = await get(user, "/availability/mine");
      expect(mine.statusCode).toBe(200);
      expect(mine.json().data.map((s: { id: string }) => s.id)).toEqual([
        slot.id,
      ]);
      expect(mine.json().meta).toMatchObject({ total: 1, page: 1 });
    });

    it("lists only the caller's slots, with the same filters", async () => {
      const a = await data.createDoctor({ verified: true });
      const b = await data.createDoctor({ verified: true });
      await data.createSlot({ doctorId: a.doctor.id });
      await data.createSlot({ doctorId: b.doctor.id });
      const later = await data.createSlot({
        doctorId: a.doctor.id,
        startsInMinutes: 3 * 24 * 60,
      });

      const all = await get(a.user, "/availability/mine");
      expect(all.json().meta.total).toBe(2);

      const day = later.startTime.toISOString();
      const filtered = await get(
        a.user,
        `/availability/mine?startDate=${encodeURIComponent(day)}`,
      );
      expect(filtered.json().data.map((s: { id: string }) => s.id)).toEqual([
        later.id,
      ]);
    });

    it("is for doctors with a profile", async () => {
      const patient = await data.createPatient();
      expect((await get(patient, "/availability/mine")).statusCode).toBe(403);

      const noProfile = await data.createUser({ role: "DOCTOR" });
      const res = await get(noProfile, "/availability/mine");
      expect(res.statusCode).toBe(404);
      expect(res.json().errorCode).toBe("DOCTOR_PROFILE_REQUIRED");
    });
  });

  describe("GET /consultations/:id/review", () => {
    async function completedVisit() {
      const { doctor } = await data.createDoctor({ verified: true });
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.COMPLETED,
      });
      return { patient, doctor, consultation };
    }

    it("answers null before the patient writes a review, then the review", async () => {
      const { patient, doctor, consultation } = await completedVisit();
      const url = `/consultations/${consultation.id}/review`;

      const before = await get(patient, url);
      expect(before.statusCode).toBe(200);
      expect(before.json().data).toEqual({ review: null });

      const review = await prisma.review.create({
        data: {
          consultationId: consultation.id,
          doctorId: doctor.id,
          patientId: patient.id,
          rating: 4,
          comment: "Listened carefully and explained the plan",
        },
      });
      const after = await get(patient, url);
      expect(after.statusCode).toBe(200);
      expect(after.json().data.review).toMatchObject({
        id: review.id,
        rating: 4,
      });
    });

    it("refuses other people's consultations and unknown ones", async () => {
      const { consultation } = await completedVisit();
      const stranger = await data.createPatient();
      const url = `/consultations/${consultation.id}/review`;
      expect((await get(stranger, url)).statusCode).toBe(403);

      const { user: doctorUser } = await data.createDoctor({ verified: true });
      expect((await get(doctorUser, url)).statusCode).toBe(403);

      const unknown = await get(
        stranger,
        "/consultations/00000000-0000-4000-8000-000000000000/review",
      );
      expect(unknown.statusCode).toBe(404);
    });
  });

  describe("admin payment records", () => {
    it("carry the payment's disputes and what is left to refund", async () => {
      const { doctor } = await data.createDoctor({ verified: true, fee: 1000 });
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { payment } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      await prisma.refund.create({
        data: {
          paymentId: payment.id,
          amount: 150,
          cause: RefundCause.ADMIN,
          status: RefundStatus.PENDING,
          reason: "Partly refunded for a late start",
        },
      });
      const dispute = await prisma.dispute.create({
        data: {
          paymentId: payment.id,
          amount: 200,
          reason: "Patient says the call dropped",
          status: DisputeStatus.OPEN,
        },
      });

      const admin = await data.createUser({ role: "ADMIN" });
      const res = await get(admin, `/admin/payments?patientId=${patient.id}`);
      expect(res.statusCode).toBe(200);
      const [record] = res.json().data;
      expect(record.disputes).toEqual([
        expect.objectContaining({
          id: dispute.id,
          amount: "200.00",
          status: "OPEN",
        }),
      ]);
      // 1000 paid, 150 still refunding, 200 held by an open dispute.
      expect(record.funds).toEqual({
        returned: "0.00",
        refunding: "150.00",
        disputed: "200.00",
        available: "650.00",
      });
    });

    it("are not shown to the patient with those fields", async () => {
      const { doctor } = await data.createDoctor({ verified: true });
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      const res = await get(patient, "/payments/my");
      expect(res.statusCode).toBe(200);
      const [record] = res.json().data;
      expect(record).toBeDefined();
      expect(record).not.toHaveProperty("funds");
      expect(record).not.toHaveProperty("disputes");
    });
  });
});
