/**
 * Phase 3 integration tests: booking, cancellation, expiry, the status
 * endpoint and slot management under concurrency. Run against the real
 * Postgres test database.
 *
 * The expiry job is global (it scans every unpaid booking), and test files
 * run in parallel, so assertions here only look at rows this file created.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  ConsultationType,
  IdempotencyStatus,
  PaymentStatus,
  Prisma,
  SlotStatus,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  BookingsRepository,
  bookingsRepository,
  generateBookingReference,
} from "../../src/modules/bookings/bookings.repository.js";
import {
  expireUnpaidBookings,
  runBookingMaintenance,
} from "../../src/modules/bookings/booking-maintenance.js";
import { consultationLifecycle } from "../../src/modules/consultations/consultation-lifecycle.service.js";
import {
  ConcurrencyConflictError,
  SlotUnavailableError,
} from "../../src/shared/errors/app-error.js";
import { IDEMPOTENCY_STALE_MS } from "../../src/shared/middleware/idempotency.middleware.js";
import {
  authHeader,
  buildTestApp,
  minutesFromNow,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

type U = Parameters<typeof authHeader>[0];

describe("Phase 3 — booking integrity", () => {
  let app: FastifyInstance;
  const data = new TestData();

  const book = (patient: U, slotId: string, key?: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/bookings/",
      headers: {
        ...authHeader(patient),
        ...(key ? { "idempotency-key": key } : {}),
      },
      payload: { slotId, consultationType: "VIDEO" },
    });

  const cancel = (user: U, id: string, reason = "Change of plans") =>
    app.inject({
      method: "POST",
      url: `/api/v1/bookings/${id}/cancel`,
      headers: authHeader(user),
      payload: { cancellationReason: reason },
    });

  const patchStatus = (user: U, id: string, payload: object) =>
    app.inject({
      method: "PATCH",
      url: `/api/v1/consultations/${id}/status`,
      headers: authHeader(user),
      payload,
    });

  const slotStatus = async (id: string) =>
    (await prisma.availabilitySlot.findUniqueOrThrow({ where: { id } })).status;

  /** A verified doctor with one open slot tomorrow. */
  async function openSlot(opts: { startsInMinutes?: number } = {}) {
    const { user, doctor } = await data.createDoctor();
    const slot = await data.createSlot({
      doctorId: doctor.id,
      startsInMinutes: opts.startsInMinutes,
    });
    return { doctorUser: user, doctor, slot };
  }

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  describe("booking", () => {
    it("creates a PENDING_PAYMENT booking that holds the slot until paymentDueAt", async () => {
      const { slot, doctor } = await openSlot();
      const patient = await data.createPatient();
      const before = Date.now();
      const res = await book(patient, slot.id);
      expect(res.statusCode).toBe(201);
      const c = res.json().data.consultation;
      expect(c.status).toBe("PENDING_PAYMENT");
      // activeSlotId is internal; the API does not expose it (Phase 5 DTO).
      expect(c).not.toHaveProperty("activeSlotId");
      expect(
        (await prisma.consultation.findUniqueOrThrow({ where: { id: c.id } }))
          .activeSlotId,
      ).toBe(slot.id);
      expect(c.payment).toMatchObject({ status: "INITIATED" });
      const due = new Date(c.paymentDueAt).getTime();
      expect(due).toBeGreaterThanOrEqual(before + 15 * 60_000 - 1000);
      expect(due).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 1000);
      expect(await slotStatus(slot.id)).toBe(SlotStatus.BOOKED);
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { consultationId: c.id },
      });
      expect(payment.idempotencyKey).toBe(`pay_${c.id}`);
      expect(payment.amount.toString()).toBe(doctor.consultationFee.toString());
    });

    it("cancel -> rebook three times keeps full history and one active booking", async () => {
      const { slot } = await openSlot();
      for (let i = 0; i < 3; i++) {
        const p = await data.createPatient();
        const b = await book(p, slot.id);
        expect(b.statusCode, b.body).toBe(201);
        expect(
          (await cancel(p, b.json().data.consultation.id)).statusCode,
        ).toBe(200);
        expect(await slotStatus(slot.id)).toBe(SlotStatus.AVAILABLE);
      }
      const last = await book(await data.createPatient(), slot.id);
      expect(last.statusCode).toBe(201);
      const rows = await prisma.consultation.findMany({
        where: { slotId: slot.id },
      });
      expect(rows).toHaveLength(4);
      expect(
        rows.filter((r) => r.status === ConsultationStatus.CANCELLED),
      ).toHaveLength(3);
      expect(rows.filter((r) => r.activeSlotId === slot.id)).toHaveLength(1);
    });

    it("10 parallel bookings of a freed slot: exactly one wins, the rest get SLOT_UNAVAILABLE", async () => {
      const { slot } = await openSlot();
      const first = await data.createPatient();
      const b = await book(first, slot.id);
      await cancel(first, b.json().data.consultation.id);

      const patients = await Promise.all(
        Array.from({ length: 10 }, () => data.createPatient()),
      );
      const results = await Promise.all(patients.map((p) => book(p, slot.id)));
      const codes = results.map((r) => r.statusCode);
      expect(codes.filter((c) => c === 201)).toHaveLength(1);
      for (const r of results.filter((x) => x.statusCode !== 201)) {
        expect(r.statusCode).toBe(409);
        expect(r.json().errorCode).toBe("SLOT_UNAVAILABLE");
      }
      expect(
        await prisma.consultation.count({
          where: { slotId: slot.id, activeSlotId: { not: null } },
        }),
      ).toBe(1);
    });

    it("refuses a cancelled slot, a past slot and an unknown slot", async () => {
      const { doctor } = await data.createDoctor();
      const patient = await data.createPatient();
      const cancelled = await data.createSlot({
        doctorId: doctor.id,
        status: SlotStatus.CANCELLED,
      });
      const past = await data.createSlot({
        doctorId: doctor.id,
        startsInMinutes: -60,
      });
      const r1 = await book(patient, cancelled.id);
      expect(r1.statusCode).toBe(409);
      expect(r1.json().errorCode).toBe("SLOT_UNAVAILABLE");
      expect((await book(patient, past.id)).statusCode).toBe(400);
      expect(
        (await book(patient, "00000000-0000-4000-8000-000000000000"))
          .statusCode,
      ).toBe(404);
    });

    it("QA-15: says why an unverified doctor's slot cannot be booked", async () => {
      const { doctor } = await data.createDoctor({ verified: false });
      const slot = await data.createSlot({ doctorId: doctor.id });
      const res = await book(await data.createPatient(), slot.id);
      expect(res.json().errorCode).toBe("DOCTOR_NOT_VERIFIED");
      expect(await slotStatus(slot.id)).toBe(SlotStatus.AVAILABLE);
    });

    it("a HELD slot with a live hold is unavailable; an expired hold is not", async () => {
      const { doctor } = await data.createDoctor();
      const live = await data.createSlot({
        doctorId: doctor.id,
        status: SlotStatus.HELD,
      });
      await prisma.availabilitySlot.update({
        where: { id: live.id },
        data: { heldUntil: minutesFromNow(10) },
      });
      const stale = await data.createSlot({
        doctorId: doctor.id,
        startsInMinutes: 2 * 24 * 60,
        status: SlotStatus.HELD,
      });
      await prisma.availabilitySlot.update({
        where: { id: stale.id },
        data: { heldUntil: minutesFromNow(-1) },
      });
      const patient = await data.createPatient();
      expect((await book(patient, live.id)).statusCode).toBe(409);
      expect((await book(patient, stale.id)).statusCode).toBe(201);
    });

    it("retries a booking-reference collision and gives up cleanly when it keeps colliding", async () => {
      const { slot, doctor } = await openSlot();
      const taken = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot: await data.createSlot({
          doctorId: doctor.id,
          startsInMinutes: 3 * 24 * 60,
        }),
      });
      const repo = new BookingsRepository();
      let calls = 0;
      repo.referenceGenerator = (now) =>
        ++calls === 1
          ? taken.consultation.bookingReference
          : generateBookingReference(now);
      const patient = await data.createPatient();
      const { consultation } = await repo.createBookingAtomic({
        patientId: patient.id,
        slotId: slot.id,
        consultationType: ConsultationType.VIDEO,
      });
      expect(calls).toBe(2);
      expect(consultation.bookingReference).not.toBe(
        taken.consultation.bookingReference,
      );

      const slot2 = await data.createSlot({
        doctorId: doctor.id,
        startsInMinutes: 4 * 24 * 60,
      });
      repo.referenceGenerator = () => taken.consultation.bookingReference;
      await expect(
        repo.createBookingAtomic({
          patientId: patient.id,
          slotId: slot2.id,
          consultationType: ConsultationType.VIDEO,
        }),
      ).rejects.toBeInstanceOf(ConcurrencyConflictError);
      // Nothing from the failed attempts survived.
      expect(await slotStatus(slot2.id)).toBe(SlotStatus.AVAILABLE);
      expect(
        await prisma.consultation.count({ where: { slotId: slot2.id } }),
      ).toBe(0);
    });
  });

  it("database overload answers 503 with Retry-After and releases the idempotency key", async () => {
    const { slot } = await openSlot();
    const patient = await data.createPatient();
    const key = `busy-db-${uniqueTag()}`;
    const spy = vi
      .spyOn(bookingsRepository, "createBookingAtomic")
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError(
          "Unable to start a transaction in the given time.",
          {
            code: "P2028",
            clientVersion: "test",
          },
        ),
      );
    try {
      const res = await book(patient, slot.id, key);
      expect(res.statusCode).toBe(503);
      expect(res.headers["retry-after"]).toBe("1");
      expect(res.json().errorCode).toBe("SERVICE_UNAVAILABLE");
    } finally {
      spy.mockRestore();
    }
    expect(
      await prisma.idempotencyRecord.count({
        where: { userId: patient.id, key },
      }),
    ).toBe(0);
    expect((await book(patient, slot.id, key)).statusCode).toBe(201);
  });

  describe("cancellation", () => {
    it("a paid booking moves to REFUND_PENDING and frees the slot", async () => {
      const { slot, doctor } = await openSlot();
      const patient = await data.createPatient();
      const { consultation, payment } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      const res = await cancel(patient, consultation.id);
      expect(res.statusCode).toBe(200);
      const c = res.json().data.consultation;
      expect(c.status).toBe("CANCELLED");
      expect(c.cancelledBy).toBe(patient.id);
      expect(
        (await prisma.consultation.findUniqueOrThrow({ where: { id: c.id } }))
          .activeSlotId,
      ).toBeNull();
      expect(
        (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } }))
          .status,
      ).toBe(PaymentStatus.REFUND_PENDING);
      expect(await slotStatus(slot.id)).toBe(SlotStatus.AVAILABLE);
      const audit = await prisma.auditLog.findFirst({
        where: {
          resourceId: consultation.id,
          action: "CONSULTATION_BOOKING_CANCELLED",
        },
      });
      expect(audit?.metadata).toMatchObject({
        refundPending: true,
        slotFreed: true,
      });
    });

    it("an unpaid booking's payment is left as it was", async () => {
      const { slot, doctor } = await openSlot();
      const patient = await data.createPatient();
      const { consultation, payment } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
      });
      expect((await cancel(patient, consultation.id)).statusCode).toBe(200);
      expect(
        (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } }))
          .status,
      ).toBe(PaymentStatus.INITIATED);
    });

    it("a slot whose time has passed stays BOOKED after cancellation", async () => {
      const { user: doctorUser, doctor } = await data.createDoctor();
      const slot = await data.createSlot({
        doctorId: doctor.id,
        startsInMinutes: -30,
      });
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        status: ConsultationStatus.IN_PROGRESS,
      });
      expect((await cancel(doctorUser, consultation.id)).statusCode).toBe(200);
      expect(await slotStatus(slot.id)).toBe(SlotStatus.BOOKED);
    });

    it("patients cannot cancel IN_PROGRESS; the doctor can; strangers get 403; twice is 409", async () => {
      const { slot, doctor, doctorUser } = await openSlot();
      const patient = await data.createPatient();
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.IN_PROGRESS,
      });
      const byPatient = await cancel(patient, consultation.id);
      expect(byPatient.statusCode).toBe(409);
      expect(byPatient.json().errorCode).toBe("INVALID_STATE_TRANSITION");
      expect(
        (await cancel(await data.createPatient(), consultation.id)).statusCode,
      ).toBe(403);
      expect((await cancel(doctorUser, consultation.id)).statusCode).toBe(200);
      expect((await cancel(doctorUser, consultation.id)).statusCode).toBe(409);
    });

    it("two parallel cancellations: one succeeds, one is told it is already cancelled", async () => {
      const { slot, doctor } = await openSlot();
      const patient = await data.createPatient();
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
      });
      const codes = (
        await Promise.all([
          cancel(patient, consultation.id),
          cancel(patient, consultation.id),
        ])
      )
        .map((r) => r.statusCode)
        .sort();
      expect(codes).toEqual([200, 409]);
    });

    it("un-verifying a doctor keeps their existing bookings, which stay cancellable", async () => {
      const { slot, doctor } = await openSlot();
      const patient = await data.createPatient();
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      await prisma.doctor.update({
        where: { id: doctor.id },
        data: { isVerified: false },
      });
      const seen = await app.inject({
        method: "GET",
        url: `/api/v1/bookings/${consultation.id}`,
        headers: authHeader(patient),
      });
      expect(seen.json().data.consultation.status).toBe("SCHEDULED");
      expect((await cancel(patient, consultation.id)).statusCode).toBe(200);
      // The freed slot cannot be re-booked while the doctor is unverified.
      const rebook = await book(await data.createPatient(), slot.id);
      expect(rebook.json().errorCode).toBe("DOCTOR_NOT_VERIFIED");
    });

    it("an admin can cancel any booking", async () => {
      const { slot, doctor } = await openSlot();
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const admin = await data.createAdmin();
      expect((await cancel(admin, consultation.id)).statusCode).toBe(200);
    });
  });

  describe("payment-hold expiry", () => {
    async function expiredBooking() {
      const { slot, doctor } = await openSlot();
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        paymentDueAt: minutesFromNow(-1),
      });
      return { slot, consultation };
    }

    it("booking an expired hold's slot cancels it as SYSTEM and audits it", async () => {
      const { slot, consultation } = await expiredBooking();
      const res = await book(await data.createPatient(), slot.id);
      expect(res.statusCode).toBe(201);
      const old = await prisma.consultation.findUniqueOrThrow({
        where: { id: consultation.id },
      });
      expect(old.status).toBe(ConsultationStatus.CANCELLED);
      expect(old.cancelledBy).toBeNull();
      expect(old.activeSlotId).toBeNull();
      expect(
        await prisma.auditLog.count({
          where: {
            resourceId: consultation.id,
            action: "CONSULTATION_PAYMENT_HOLD_EXPIRED",
            actorRole: "SYSTEM",
          },
        }),
      ).toBe(1);
    });

    it("a booking paid just before expiry keeps its slot", async () => {
      const { slot, doctor } = await openSlot();
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
        paymentDueAt: minutesFromNow(-1),
      });
      expect((await book(await data.createPatient(), slot.id)).statusCode).toBe(
        409,
      );
      await expireUnpaidBookings();
      const c = await prisma.consultation.findUniqueOrThrow({
        where: { id: consultation.id },
      });
      expect(c.status).toBe(ConsultationStatus.SCHEDULED);
    });

    it("an unexpired hold is not touched by the job", async () => {
      const { slot, doctor } = await openSlot();
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        paymentDueAt: minutesFromNow(5),
      });
      await expireUnpaidBookings();
      const c = await prisma.consultation.findUniqueOrThrow({
        where: { id: consultation.id },
      });
      expect(c.status).toBe(ConsultationStatus.PENDING_PAYMENT);
    });

    it("two job runs in parallel expire each booking exactly once", async () => {
      const bookings = await Promise.all(
        Array.from({ length: 6 }, expiredBooking),
      );
      await Promise.all([runBookingMaintenance(), runBookingMaintenance()]);
      for (const { slot, consultation } of bookings) {
        const c = await prisma.consultation.findUniqueOrThrow({
          where: { id: consultation.id },
        });
        expect(c.status).toBe(ConsultationStatus.CANCELLED);
        expect(await slotStatus(slot.id)).toBe(SlotStatus.AVAILABLE);
        expect(
          await prisma.auditLog.count({
            where: {
              resourceId: consultation.id,
              action: "CONSULTATION_PAYMENT_HOLD_EXPIRED",
            },
          }),
        ).toBe(1);
      }
    });

    it("skips a booking whose slot another transaction holds, and expires it next run", async () => {
      const { slot, consultation } = await expiredBooking();
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => (locked = r));
      const holder = prisma.$transaction(async (tx) => {
        await consultationLifecycle.lockSlot(tx, slot.id);
        locked();
        await released;
      });
      await lockTaken;
      await expireUnpaidBookings();
      expect(
        (
          await prisma.consultation.findUniqueOrThrow({
            where: { id: consultation.id },
          })
        ).status,
      ).toBe(ConsultationStatus.PENDING_PAYMENT);
      release();
      await holder;
      await expireUnpaidBookings();
      expect(
        (
          await prisma.consultation.findUniqueOrThrow({
            where: { id: consultation.id },
          })
        ).status,
      ).toBe(ConsultationStatus.CANCELLED);
    });
  });

  describe("status endpoint", () => {
    it("QA-07: requires a cancellationReason to cancel", async () => {
      const { slot, doctor, doctorUser } = await openSlot();
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const res = await patchStatus(doctorUser, consultation.id, {
        status: "CANCELLED",
      });
      expect(res.statusCode).toBe(400);
      expect(await slotStatus(slot.id)).toBe(SlotStatus.BOOKED);
    });

    it("QA-18: an admin may confirm an unpaid booking only with an audited overrideReason", async () => {
      const { slot, doctor } = await openSlot();
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        paymentDueAt: minutesFromNow(10),
      });
      const admin = await data.createAdmin();
      const bare = await patchStatus(admin, consultation.id, {
        status: "SCHEDULED",
      });
      expect(bare.statusCode).toBe(409);
      const ok = await patchStatus(admin, consultation.id, {
        status: "SCHEDULED",
        overrideReason: "Paid in cash at the clinic",
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data.consultation.paymentDueAt).toBeNull();
      const audit = await prisma.auditLog.findFirst({
        where: {
          resourceId: consultation.id,
          action: "CONSULTATION_PAYMENT_OVERRIDDEN",
        },
      });
      expect(audit?.metadata).toMatchObject({
        overrideReason: "Paid in cash at the clinic",
      });
    });

    it("starts only while the room is open, like joining", async () => {
      const early = await openSlot({ startsInMinutes: 60 });
      const { consultation: tomorrow } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor: early.doctor,
        slot: early.slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const tooEarly = await patchStatus(early.doctorUser, tomorrow.id, {
        status: "IN_PROGRESS",
      });
      expect(tooEarly.statusCode).toBe(409);
      expect(tooEarly.json()).toMatchObject({
        errorCode: "CONSULTATION_NOT_OPEN",
        errors: { reason: "TOO_EARLY" },
      });

      // Ten minutes before the start the room is open, and so is starting.
      const soon = await openSlot({ startsInMinutes: 9 });
      const { consultation: now } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor: soon.doctor,
        slot: soon.slot,
        status: ConsultationStatus.SCHEDULED,
      });
      expect(
        (await patchStatus(soon.doctorUser, now.id, { status: "IN_PROGRESS" }))
          .statusCode,
      ).toBe(200);
    });

    it("walks SCHEDULED -> IN_PROGRESS -> COMPLETED and stamps the times", async () => {
      const { slot, doctor, doctorUser } = await openSlot({
        startsInMinutes: 5,
      });
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const start = await patchStatus(doctorUser, consultation.id, {
        status: "IN_PROGRESS",
      });
      expect(start.json().data.consultation.actualStartTime).not.toBeNull();
      const done = await patchStatus(doctorUser, consultation.id, {
        status: "COMPLETED",
      });
      expect(done.statusCode).toBe(200);
      expect(done.json().data.consultation).toMatchObject({
        status: "COMPLETED",
      });
      expect(done.json().data.consultation.actualEndTime).not.toBeNull();
    });

    it("two parallel transitions from the same state: one wins, one gets 409", async () => {
      const { slot, doctor, doctorUser } = await openSlot({
        startsInMinutes: 5,
      });
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const results = await Promise.all([
        patchStatus(doctorUser, consultation.id, { status: "IN_PROGRESS" }),
        patchStatus(doctorUser, consultation.id, { status: "NO_SHOW" }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    });

    it("patients and other doctors cannot change the status", async () => {
      const { slot, doctor } = await openSlot();
      const patient = await data.createPatient();
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const other = await data.createDoctor();
      expect(
        (await patchStatus(patient, consultation.id, { status: "IN_PROGRESS" }))
          .statusCode,
      ).toBe(403);
      expect(
        (
          await patchStatus(other.user, consultation.id, {
            status: "IN_PROGRESS",
          })
        ).statusCode,
      ).toBe(403);
    });
  });

  describe("my-bookings", () => {
    it("QA-03: a doctor without a profile is told to create one; admins are refused", async () => {
      const bare = await data.createUser({ role: "DOCTOR" });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings",
        headers: authHeader(bare),
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().errorCode).toBe("DOCTOR_PROFILE_REQUIRED");
      const admin = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings",
        headers: authHeader(await data.createAdmin()),
      });
      expect(admin.statusCode).toBe(403);
    });

    it("a doctor sees only their own bookings, filtered by status", async () => {
      const a = await openSlot();
      const b = await openSlot();
      const patient = await data.createPatient();
      await data.createBooking({
        patientId: patient.id,
        doctor: a.doctor,
        slot: a.slot,
        status: ConsultationStatus.SCHEDULED,
      });
      await data.createBooking({
        patientId: patient.id,
        doctor: b.doctor,
        slot: b.slot,
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings?status=SCHEDULED",
        headers: authHeader(a.doctorUser),
      });
      expect(res.json().data).toHaveLength(1);
      expect(res.json().meta.total).toBe(1);
      const none = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings?status=PENDING_PAYMENT",
        headers: authHeader(a.doctorUser),
      });
      expect(none.json().data).toHaveLength(0);
    });
  });

  describe("availability", () => {
    const createSlot = (user: U, start: Date, minutes = 30) =>
      app.inject({
        method: "POST",
        url: "/api/v1/availability/",
        headers: authHeader(user),
        payload: {
          startTime: start.toISOString(),
          endTime: new Date(start.getTime() + minutes * 60_000).toISOString(),
        },
      });

    it("slot cancellation racing a booking: never both succeed", async () => {
      for (let i = 0; i < 5; i++) {
        const { slot, doctorUser } = await openSlot({
          startsInMinutes: (2 + i) * 24 * 60,
        });
        const [b, d] = await Promise.all([
          book(await data.createPatient(), slot.id),
          app.inject({
            method: "DELETE",
            url: `/api/v1/availability/${slot.id}`,
            headers: authHeader(doctorUser),
          }),
        ]);
        const outcome = `${b.statusCode}/${d.statusCode}`;
        expect(["201/409", "409/200"], outcome).toContain(outcome);
        const active = await prisma.consultation.count({
          where: { activeSlotId: slot.id },
        });
        const status = await slotStatus(slot.id);
        if (b.statusCode === 201) {
          expect(active).toBe(1);
          expect(status).toBe(SlotStatus.BOOKED);
        } else {
          expect(b.json().errorCode).toBe("SLOT_UNAVAILABLE");
          expect(active).toBe(0);
          expect(status).toBe(SlotStatus.CANCELLED);
        }
      }
    });

    it("cancelling a cancelled slot is a no-op; an active booking blocks cancellation", async () => {
      const { slot, doctor, doctorUser } = await openSlot();
      const del = () =>
        app.inject({
          method: "DELETE",
          url: `/api/v1/availability/${slot.id}`,
          headers: authHeader(doctorUser),
        });
      // An active booking blocks it even if the slot flag were out of step.
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
      });
      await prisma.availabilitySlot.update({
        where: { id: slot.id },
        data: { status: SlotStatus.AVAILABLE },
      });
      expect((await del()).statusCode).toBe(409);
      await prisma.consultation.update({
        where: { id: consultation.id },
        data: { status: ConsultationStatus.CANCELLED, activeSlotId: null },
      });
      expect((await del()).statusCode).toBe(200);
      const again = await del();
      expect(again.statusCode).toBe(200);
      expect(again.json().data.slot.status).toBe("CANCELLED");
    });

    it("another doctor cannot cancel the slot; a user without a profile is told to create one", async () => {
      const { slot } = await openSlot();
      const other = await data.createDoctor();
      const res = await app.inject({
        method: "DELETE",
        url: `/api/v1/availability/${slot.id}`,
        headers: authHeader(other.user),
      });
      expect(res.statusCode).toBe(403);
      const bare = await data.createUser({ role: "DOCTOR" });
      const noProfile = await createSlot(bare, minutesFromNow(7 * 24 * 60));
      expect(noProfile.json().errorCode).toBe("DOCTOR_PROFILE_REQUIRED");
    });

    it("bulk creation re-opens cancelled slots and skips overlaps", async () => {
      const { user } = await data.createDoctor();
      const date = new Date(Date.now() + 9 * 24 * 60 * 60_000)
        .toISOString()
        .slice(0, 10);
      const bulk = () =>
        app.inject({
          method: "POST",
          url: "/api/v1/availability/bulk",
          headers: authHeader(user),
          payload: {
            date,
            startHour: 9,
            endHour: 11,
            slotDurationMinutes: 30,
            bufferMinutes: 10,
          },
        });
      const first = await bulk();
      expect(first.statusCode).toBe(201);
      expect(first.json().data).toMatchObject({
        created: 3,
        reactivated: 0,
        skipped: 0,
      });
      const firstSlot = first.json().data.slots[0];
      await app.inject({
        method: "DELETE",
        url: `/api/v1/availability/${firstSlot.id}`,
        headers: authHeader(user),
      });
      const second = await bulk();
      expect(second.statusCode).toBe(201);
      expect(second.json().data).toMatchObject({
        created: 0,
        reactivated: 1,
        skipped: 2,
      });
      expect(second.json().data.slots[0].id).toBe(firstSlot.id);
      const third = await bulk();
      expect(third.statusCode).toBe(409);
    });

    it("the public list hides unverified doctors' slots", async () => {
      const verified = await openSlot();
      const { doctor: unverified } = await data.createDoctor({
        verified: false,
      });
      const hidden = await data.createSlot({ doctorId: unverified.id });
      const list = async (doctorId: string) =>
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/availability/?doctorId=${doctorId}`,
          })
        ).json().data as Array<{ id: string }>;
      expect((await list(verified.doctor.id)).map((s) => s.id)).toContain(
        verified.slot.id,
      );
      expect((await list(unverified.id)).map((s) => s.id)).not.toContain(
        hidden.id,
      );
    });
  });

  describe("idempotency", () => {
    it("rejects malformed keys", async () => {
      const { slot } = await openSlot();
      const patient = await data.createPatient();
      expect((await book(patient, slot.id, "x".repeat(256))).statusCode).toBe(
        400,
      );
      expect((await book(patient, slot.id, "has space")).statusCode).toBe(400);
      expect(await slotStatus(slot.id)).toBe(SlotStatus.AVAILABLE);
    });

    it("a failed request releases its key so a retry runs again", async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({
        doctorId: doctor.id,
        status: SlotStatus.CANCELLED,
      });
      const patient = await data.createPatient();
      const key = `fail-${uniqueTag()}`;
      expect((await book(patient, slot.id, key)).statusCode).toBe(409);
      expect(
        await prisma.idempotencyRecord.count({
          where: { userId: patient.id, key },
        }),
      ).toBe(0);
      await prisma.availabilitySlot.update({
        where: { id: slot.id },
        data: { status: SlotStatus.AVAILABLE },
      });
      const retry = await book(patient, slot.id, key);
      expect(retry.statusCode).toBe(201);
      expect(retry.headers["x-idempotent-replay"]).toBeUndefined();
      const rec = await prisma.idempotencyRecord.findUniqueOrThrow({
        where: { userId_key: { userId: patient.id, key } },
      });
      expect(rec.status).toBe(IdempotencyStatus.COMPLETED);
      expect(rec.statusCode).toBe(201);
    });

    it("a fresh in-progress reservation answers 409; a stale one is taken over", async () => {
      const { slot } = await openSlot();
      const patient = await data.createPatient();
      const key = `busy-${uniqueTag()}`;
      // Reserve the key the way a request that is still running would.
      const first = await book(patient, slot.id, key);
      const rec = await prisma.idempotencyRecord.findUniqueOrThrow({
        where: { userId_key: { userId: patient.id, key } },
      });
      await prisma.idempotencyRecord.update({
        where: { id: rec.id },
        data: {
          status: IdempotencyStatus.IN_PROGRESS,
          statusCode: null,
          responseBody: null,
        },
      });
      const busy = await book(patient, slot.id, key);
      expect(busy.statusCode).toBe(409);
      expect(busy.json().errorCode).toBe("IDEMPOTENCY_IN_PROGRESS");

      await prisma.idempotencyRecord.update({
        where: { id: rec.id },
        data: { createdAt: new Date(Date.now() - IDEMPOTENCY_STALE_MS - 1000) },
      });
      // The takeover re-runs the request; the slot is already taken by the
      // first run, so the honest answer is SLOT_UNAVAILABLE, and the key is
      // released again.
      const takeover = await book(patient, slot.id, key);
      expect(first.statusCode).toBe(201);
      expect(takeover.json().errorCode).toBe("SLOT_UNAVAILABLE");
      expect(
        await prisma.idempotencyRecord.count({ where: { id: rec.id } }),
      ).toBe(0);
    });

    it("the same key from two users runs twice, once for each", async () => {
      const { doctor } = await data.createDoctor();
      const [s1, s2] = [
        await data.createSlot({ doctorId: doctor.id }),
        await data.createSlot({
          doctorId: doctor.id,
          startsInMinutes: 2 * 24 * 60,
        }),
      ];
      const key = `both-${uniqueTag()}`;
      const [a, b] = [await data.createPatient(), await data.createPatient()];
      const ra = await book(a, s1.id, key);
      const rb = await book(b, s2.id, key);
      expect([ra.statusCode, rb.statusCode]).toEqual([201, 201]);
      expect(rb.json().data.consultation.patientId).toBe(b.id);
    });

    it("the job purges expired records", async () => {
      const patient = await data.createPatient();
      const rec = await prisma.idempotencyRecord.create({
        data: {
          userId: patient.id,
          key: `old-${uniqueTag()}`,
          resourcePath: "/api/v1/bookings/",
          requestHash: "0".repeat(64),
          expiresAt: new Date(Date.now() - 1000),
        },
      });
      const result = await runBookingMaintenance();
      expect(result.purgedIdempotencyRecords).toBeGreaterThanOrEqual(1);
      expect(
        await prisma.idempotencyRecord.count({ where: { id: rec.id } }),
      ).toBe(0);
    });
  });

  it("SlotUnavailableError is a 409 with its own code", () => {
    const e = new SlotUnavailableError();
    expect([e.statusCode, e.errorCode]).toEqual([409, "SLOT_UNAVAILABLE"]);
  });
});
