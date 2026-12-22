/**
 * Phase 10: rescheduling, booking by reference, the specialties catalogue,
 * the next open slot on search cards, and deactivated doctors (P10-01).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  AuditOutcome,
  ConsultationStatus,
  PaymentStatus,
  SlotStatus,
  type Doctor,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { getRedisClient } from "../../src/config/redis.js";
import { env } from "../../src/config/environment.js";
import {
  BookingMovedError,
  consultationLifecycle,
} from "../../src/modules/consultations/consultation-lifecycle.service.js";
import { SPECIALTIES_CACHE_KEY } from "../../src/modules/specialties/specialties.service.js";
import { zonedDate } from "../../src/shared/utils/timezone.js";
import { buildTestApp } from "../helpers/app.js";
import { authHeader } from "../helpers/auth.js";
import { TestData, uniqueTag } from "../helpers/factories.js";

describe("Phase 10 — rescheduling and finding (integration)", () => {
  const data = new TestData();
  let app: FastifyInstance;
  let patient: User;

  beforeAll(async () => {
    app = await buildTestApp();
    patient = await data.createPatient();
  });
  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  const call = (
    method: "GET" | "POST",
    url: string,
    user?: User,
    payload?: object,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { ...(user ? authHeader(user) : {}), ...headers },
      payload,
    });
  const slotStatus = async (id: string) =>
    (await prisma.availabilitySlot.findUniqueOrThrow({ where: { id } })).status;
  const bookingRow = (id: string) =>
    prisma.consultation.findUniqueOrThrow({
      where: { id },
      include: { slot: true },
    });

  describe("POST /bookings/:id/reschedule", () => {
    async function booked(
      opts: {
        startsInMinutes?: number;
        status?: ConsultationStatus;
        doctor?: Doctor;
      } = {},
    ) {
      const doctor = opts.doctor ?? (await data.createDoctor()).doctor;
      const slot = await data.createSlot({
        doctorId: doctor.id,
        startsInMinutes: opts.startsInMinutes ?? 24 * 60,
      });
      const { consultation, payment } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: opts.status ?? ConsultationStatus.SCHEDULED,
        paymentStatus: PaymentStatus.SUCCESS,
      });
      const target = await data.createSlot({
        doctorId: doctor.id,
        startsInMinutes: 48 * 60,
      });
      return { doctor, slot, target, id: consultation.id, payment };
    }
    const move = (
      id: string,
      newSlotId: string,
      user: User = patient,
      headers = {},
    ) =>
      call("POST", `/bookings/${id}/reschedule`, user, { newSlotId }, headers);

    it("moves the booking, frees the old slot, keeps the payment and reference", async () => {
      const b = await booked();
      const before = await bookingRow(b.id);
      // The fee went up since: moving costs nothing.
      await prisma.doctor.update({
        where: { id: b.doctor.id },
        data: { consultationFee: 9999 },
      });
      const res = await move(b.id, b.target.id);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.consultation).toMatchObject({
        id: b.id,
        bookingReference: before.bookingReference,
        status: "SCHEDULED",
        slotId: b.target.id,
        scheduledStartTime: b.target.startTime.toISOString(),
        scheduledEndTime: b.target.endTime.toISOString(),
        rescheduleCount: 1,
        slot: { id: b.target.id, status: "BOOKED" },
        payment: { id: b.payment.id, status: "SUCCESS", amount: "500.00" },
      });
      expect(await slotStatus(b.slot.id)).toBe(SlotStatus.AVAILABLE);
      expect((await bookingRow(b.id)).activeSlotId).toBe(b.target.id);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { resourceId: b.id, action: "CONSULTATION_RESCHEDULED" },
      });
      expect(audit).toMatchObject({
        actorId: patient.id,
        outcome: AuditOutcome.SUCCESS,
        metadata: { fromSlotId: b.slot.id, toSlotId: b.target.id },
      });

      // Someone else can book the old slot; cancelling frees the new one.
      const other = await data.createPatient();
      const taken = await call("POST", "/bookings", other, {
        slotId: b.slot.id,
      });
      expect(taken.statusCode).toBe(201);
      const cancel = await call("POST", `/bookings/${b.id}/cancel`, patient, {
        cancellationReason: "Feeling better",
      });
      expect(cancel.json().data.consultation.payment.status).toBe(
        "REFUND_PENDING",
      );
      expect(await slotStatus(b.target.id)).toBe(SlotStatus.AVAILABLE);
      expect(await slotStatus(b.slot.id)).toBe(SlotStatus.BOOKED);
    });

    it("at most twice", async () => {
      const b = await booked();
      expect((await move(b.id, b.target.id)).statusCode).toBe(200);
      expect((await move(b.id, b.slot.id)).statusCode).toBe(200);
      const third = await move(b.id, b.target.id);
      expect(third.statusCode).toBe(409);
      expect(third.json()).toMatchObject({
        errorCode: "RESCHEDULE_NOT_ALLOWED",
        errors: { reason: "LIMIT_REACHED" },
      });
      expect(await slotStatus(b.target.id)).toBe(SlotStatus.AVAILABLE);
    });

    it("refuses with a reason, and changes nothing", async () => {
      const refusal = async (
        b: Awaited<ReturnType<typeof booked>>,
        slotId: string,
      ) => {
        const res = await move(b.id, slotId);
        expect(res.statusCode).toBe(409);
        const row = await bookingRow(b.id);
        expect(row.slotId).toBe(b.slot.id);
        expect(row.rescheduleCount).toBe(0);
        return res.json().errors?.reason ?? res.json().errorCode;
      };
      const late = await booked({ startsInMinutes: 119 });
      expect(await refusal(late, late.target.id)).toBe("TOO_LATE");
      for (const status of [
        ConsultationStatus.PENDING_PAYMENT,
        ConsultationStatus.IN_PROGRESS,
        ConsultationStatus.COMPLETED,
        ConsultationStatus.CANCELLED,
        ConsultationStatus.NO_SHOW,
      ]) {
        const b = await booked({ status });
        expect(await refusal(b, b.target.id), status).toBe("NOT_SCHEDULED");
      }
      const b = await booked();
      expect(await refusal(b, b.slot.id)).toBe("SAME_SLOT");
      const elsewhere = await booked();
      expect(await refusal(b, elsewhere.target.id)).toBe("DIFFERENT_DOCTOR");

      const taken = await booked({ doctor: b.doctor, startsInMinutes: 1800 });
      expect(await refusal(b, taken.slot.id)).toBe("SLOT_UNAVAILABLE");
      await prisma.availabilitySlot.update({
        where: { id: b.target.id },
        data: { status: SlotStatus.CANCELLED },
      });
      expect(await refusal(b, b.target.id)).toBe("SLOT_UNAVAILABLE");
      await prisma.doctor.update({
        where: { id: elsewhere.doctor.id },
        data: { isVerified: false },
      });
      expect(await refusal(elsewhere, elsewhere.target.id)).toBe(
        "DOCTOR_NOT_VERIFIED",
      );
    });

    it("404 for an unknown slot or booking, 400 for a past slot or a bad body", async () => {
      const b = await booked();
      const nowhere = "00000000-0000-4000-8000-000000000000";
      expect((await move(b.id, nowhere)).statusCode).toBe(404);
      expect((await move(nowhere, b.target.id)).statusCode).toBe(404);
      expect((await move(b.id, "x")).statusCode).toBe(400);
      const past = await data.createSlot({
        doctorId: b.doctor.id,
        startsInMinutes: -60,
      });
      expect((await move(b.id, past.id)).statusCode).toBe(400);
    });

    it("only by the booking's patient; a stranger's attempt is audited", async () => {
      const b = await booked();
      const stranger = await data.createPatient();
      const doctorUser = await prisma.user.findUniqueOrThrow({
        where: { id: b.doctor.userId },
      });
      const anonymous = await call(
        "POST",
        `/bookings/${b.id}/reschedule`,
        undefined,
        { newSlotId: b.target.id },
      );
      expect(anonymous.statusCode).toBe(401);
      expect((await move(b.id, b.target.id, stranger)).statusCode).toBe(403);
      expect((await move(b.id, b.target.id, doctorUser)).statusCode).toBe(403);
      expect(
        await prisma.auditLog.count({
          where: {
            actorId: stranger.id,
            resourceId: b.id,
            action: "CONSULTATION_RESCHEDULED",
            outcome: AuditOutcome.FAILURE,
          },
        }),
      ).toBe(1);
    });

    it("takes over a slot whose unpaid booking lapsed", async () => {
      const b = await booked();
      const other = await data.createPatient();
      const lapsed = await data.createBooking({
        patientId: other.id,
        doctor: b.doctor,
        slot: b.target,
        paymentDueAt: new Date(Date.now() - 1000),
      });
      expect((await move(b.id, b.target.id)).statusCode).toBe(200);
      expect((await bookingRow(lapsed.consultation.id)).status).toBe(
        ConsultationStatus.CANCELLED,
      );
    });

    it("a retry with the same Idempotency-Key does not move it twice", async () => {
      const b = await booked();
      const headers = { "idempotency-key": `resched-${uniqueTag()}` };
      const first = await move(b.id, b.target.id, patient, headers);
      const again = await move(b.id, b.target.id, patient, headers);
      expect(again.statusCode).toBe(200);
      expect(again.headers["x-idempotent-replay"]).toBe("true");
      expect(again.json().data).toEqual(first.json().data);
      expect((await bookingRow(b.id)).rescheduleCount).toBe(1);
    });

    it("bookings racing for one slot: exactly one gets it, the rest keep theirs", async () => {
      const { doctor } = await data.createDoctor();
      const all: Array<Awaited<ReturnType<typeof booked>>> = [];
      for (let i = 0; i < 6; i++) {
        all.push(await booked({ doctor, startsInMinutes: 1440 + i * 60 }));
      }
      const target = all[0]!.target;
      const rival = await data.createPatient();
      const results = await Promise.all([
        ...all.map((b) => move(b.id, target.id)),
        call("POST", "/bookings", rival, { slotId: target.id }),
      ]);
      expect(results.filter((r) => r.statusCode < 300)).toHaveLength(1);
      for (const r of results.filter((r) => r.statusCode >= 300)) {
        expect(r.json().errorCode).toBe("SLOT_UNAVAILABLE");
      }
      for (const { id } of all) {
        const row = await bookingRow(id);
        expect(row.activeSlotId).toBe(row.slotId);
        expect(row.slot.status).toBe(SlotStatus.BOOKED);
        expect(row.scheduledStartTime).toEqual(row.slot.startTime);
      }
    });

    it("two bookings trying to swap slots are both refused, without deadlock", async () => {
      const { doctor } = await data.createDoctor();
      const a = await booked({ doctor });
      const b = await booked({ doctor, startsInMinutes: 1800 });
      for (let i = 0; i < 5; i++) {
        const both = await Promise.all([
          move(a.id, b.slot.id),
          move(b.id, a.slot.id),
        ]);
        expect(both.map((r) => r.json().errorCode)).toEqual([
          "SLOT_UNAVAILABLE",
          "SLOT_UNAVAILABLE",
        ]);
      }
    });

    it("racing a cancellation: it ends cancelled, with both slots open", async () => {
      for (let i = 0; i < 6; i++) {
        const b = await booked();
        const [moved, cancelled] = await Promise.all([
          move(b.id, b.target.id),
          call("POST", `/bookings/${b.id}/cancel`, patient, {
            cancellationReason: "Changed my mind",
          }),
        ]);
        // Whichever came first, the cancellation applies to the final slot.
        expect(cancelled.statusCode).toBe(200);
        expect([200, 409]).toContain(moved.statusCode);
        expect(await slotStatus(b.slot.id)).toBe(SlotStatus.AVAILABLE);
        expect(await slotStatus(b.target.id)).toBe(SlotStatus.AVAILABLE);
      }
    });

    it("a cancellation that read the old slot starts over with the new one", async () => {
      const b = await booked();
      let cancelling: ReturnType<typeof call> | undefined;
      // Hold the old slot, let the cancellation queue on it, then move the
      // booking underneath it.
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM availability_slots
            WHERE id = ANY(${[b.slot.id, b.target.id]}::uuid[])
            ORDER BY id FOR UPDATE`;
          cancelling = call("POST", `/bookings/${b.id}/cancel`, patient, {
            cancellationReason: "Queued behind a move",
          });
          void cancelling.then(() => undefined);
          await new Promise((r) => setTimeout(r, 400));
          await tx.consultation.update({
            where: { id: b.id },
            data: { slotId: b.target.id, activeSlotId: b.target.id },
          });
          await tx.availabilitySlot.update({
            where: { id: b.target.id },
            data: { status: SlotStatus.BOOKED },
          });
          await tx.availabilitySlot.update({
            where: { id: b.slot.id },
            data: { status: SlotStatus.AVAILABLE },
          });
        },
        { timeout: 10_000 },
      );
      expect((await cancelling!).statusCode).toBe(200);
      expect(await slotStatus(b.target.id)).toBe(SlotStatus.AVAILABLE);
      expect((await bookingRow(b.id)).status).toBe(
        ConsultationStatus.CANCELLED,
      );
    });

    it("a booking is never cancelled under the lock of another slot", async () => {
      const b = await booked();
      await expect(
        prisma.$transaction((tx) =>
          consultationLifecycle.cancelLocked(tx, {
            consultationId: b.id,
            lockedSlotId: b.target.id,
            actor: { userId: patient.id, role: "PATIENT" },
            reason: "Wrong slot locked",
          }),
        ),
      ).rejects.toBeInstanceOf(BookingMovedError);
      expect((await bookingRow(b.id)).status).toBe(
        ConsultationStatus.SCHEDULED,
      );
    });

    it("moving off a slot its template dropped closes that slot", async () => {
      const b = await booked();
      await prisma.availabilitySlot.update({
        where: { id: b.slot.id },
        data: { closeOnRelease: true },
      });
      expect((await move(b.id, b.target.id)).statusCode).toBe(200);
      expect(await slotStatus(b.slot.id)).toBe(SlotStatus.CANCELLED);
    });
  });

  it("GET /bookings/by-reference serves the parties and admins, in any case, and audits", async () => {
    const stranger = await data.createPatient();
    const admin = await data.createAdmin();
    const { user, doctor } = await data.createDoctor();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const { consultation: c } = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
    });
    const get = (u?: User, ref = c.bookingReference) =>
      call("GET", `/bookings/by-reference/${ref}`, u);
    for (const u of [patient, user, admin]) {
      const res = await get(u);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.consultation.id).toBe(c.id);
    }
    const lower = c.bookingReference.toLowerCase();
    expect((await get(patient, lower)).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(401);
    expect((await get(stranger)).statusCode).toBe(403);
    expect((await get(patient, "AMR-20260101-ZZZZZZZZ")).statusCode).toBe(404);
    expect((await get(patient, "nonsense")).statusCode).toBe(400);
    expect(
      await prisma.auditLog.count({
        where: {
          actorId: stranger.id,
          resourceId: c.id,
          outcome: AuditOutcome.FAILURE,
        },
      }),
    ).toBe(1);
  });

  describe("GET /specialties", () => {
    it("lists the active catalogue by name, and caches it", async () => {
      const redis = getRedisClient();
      await redis.del(SPECIALTIES_CACHE_KEY);
      const res = await call("GET", "/specialties");
      expect(res.statusCode).toBe(200);
      const { specialties } = res.json().data;
      expect(specialties).toHaveLength(16);
      expect(specialties).toContainEqual({
        slug: "ayurveda",
        name: "Ayurveda",
        description: expect.any(String),
      });
      const names = specialties.map((s: { name: string }) => s.name);
      expect(names).toEqual([...names].sort());
      const ttl = await redis.ttl(SPECIALTIES_CACHE_KEY);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(env.CACHE_DEFAULT_TTL_SEC);
      const cached = await call("GET", "/specialties");
      expect(cached.json().data).toEqual(res.json().data);
    });

    it("works without Redis", async () => {
      const down = () => Promise.reject(new Error("down"));
      const spies = [
        vi.spyOn(getRedisClient(), "get").mockImplementation(down),
        vi.spyOn(getRedisClient(), "setex").mockImplementation(down),
      ];
      try {
        const res = await call("GET", "/specialties");
        expect(res.json().data.specialties).toHaveLength(16);
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
    });
  });

  it("search cards show each doctor's first open future slot, or null", async () => {
    const specialty = `Next${uniqueTag()}`;
    const opts = { specialties: [specialty] };
    const { doctor: a } = await data.createDoctor(opts);
    const { doctor: b } = await data.createDoctor(opts);
    const { doctor: none } = await data.createDoctor(opts);
    const slot = (
      doctorId: string,
      startsInMinutes: number,
      status?: SlotStatus,
    ) => data.createSlot({ doctorId, startsInMinutes, status });
    await slot(a.id, -30);
    await slot(a.id, 60, SlotStatus.BOOKED);
    const later = await slot(a.id, 2880);
    const first = await slot(a.id, 120);
    const onlyB = await slot(b.id, 300);

    const cards = async (query = ""): Promise<Record<string, unknown>> => {
      const res = await call(
        "GET",
        `/search/doctors?specialty=${specialty}${query}`,
      );
      expect(res.statusCode).toBe(200);
      const items: Array<{ id: string; nextAvailableSlot: unknown }> =
        res.json().data;
      return Object.fromEntries(items.map((d) => [d.id, d.nextAvailableSlot]));
    };
    const shown = (s: { id: string; startTime: Date; endTime: Date }) => ({
      id: s.id,
      startTime: s.startTime.toISOString(),
      endTime: s.endTime.toISOString(),
    });
    const expected = {
      [a.id]: shown(first),
      [b.id]: shown(onlyB),
      [none.id]: null,
    };
    expect(await cards()).toEqual(expected);
    expect(await cards()).toEqual(expected); // from the cache

    // With a date, the first slot of that day.
    const date = zonedDate(later.startTime, "UTC");
    expect((await cards(`&availableDate=${date}&tz=UTC`))[a.id]).toEqual(
      shown(later),
    );

    // Booking it moves the card on at once.
    const booked = await call("POST", "/bookings", patient, {
      slotId: first.id,
    });
    expect(booked.statusCode).toBe(201);
    expect((await cards())[a.id]).toEqual(shown(later));
  });

  it("P10-01: a deactivated doctor is off the public site and can't be booked", async () => {
    const specialty = `Gone${uniqueTag()}`;
    const admin = await data.createAdmin();
    const { user, doctor } = await data.createDoctor({
      specialties: [specialty],
    });
    const slot = await data.createSlot({ doctorId: doctor.id });
    const visible = async () => [
      (await call("GET", `/search/doctors?specialty=${specialty}`)).json().data
        .length,
      (await call("GET", `/doctors/${doctor.id}`)).statusCode,
      (await call("GET", `/availability?doctorId=${doctor.id}`)).json().data
        .length,
    ];
    expect(await visible()).toEqual([1, 200, 1]);
    const reason = { reason: "Registration suspended" };
    const url = `/admin/users/${user.id}`;
    const off = await call("POST", `${url}/deactivate`, admin, reason);
    expect(off.statusCode).toBe(200);
    expect(await visible()).toEqual([0, 404, 0]);
    const refused = await call("POST", "/bookings", patient, {
      slotId: slot.id,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().errorCode).toBe("DOCTOR_UNAVAILABLE");
    await call("POST", `${url}/activate`, admin, reason);
    expect(await visible()).toEqual([1, 200, 1]);
  });
});
