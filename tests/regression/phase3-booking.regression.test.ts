/**
 * Phase 3 regression tests: booking, slot & consultation integrity.
 */
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { ConsultationStatus, SlotStatus } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  authHeader,
  buildTestApp,
  knownBug,
  minutesFromNow,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

describe("Phase 3 — booking, slot & consultation integrity", () => {
  let app: FastifyInstance;
  const data = new TestData();

  const book = (
    patient: Parameters<typeof authHeader>[0],
    slotId: string,
    key?: string,
  ) =>
    app.inject({
      method: "POST",
      url: "/api/v1/bookings/",
      headers: {
        ...authHeader(patient),
        ...(key ? { "idempotency-key": key } : {}),
      },
      payload: { slotId, consultationType: "VIDEO" },
    });

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  knownBug(
    "QA-49: a slot freed by a cancellation can be booked again",
    async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const [p1, p2] = [await data.createPatient(), await data.createPatient()];
      const first = await book(p1, slot.id);
      expect(first.statusCode).toBe(201);
      const cancel = await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${first.json().data.consultation.id}/cancel`,
        headers: authHeader(p1),
        payload: { cancellationReason: "Change of plans" },
      });
      expect(cancel.statusCode).toBe(200);
      const second = await book(p2, slot.id);
      expect(second.statusCode).toBe(201);
    },
  );

  knownBug(
    "QA-03: a doctor's my-bookings lists the consultations booked with them",
    async () => {
      const { user: doctorUser, doctor } = await data.createDoctor();
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/bookings/my-bookings",
        headers: authHeader(doctorUser),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toHaveLength(1);
    },
  );

  knownBug(
    "QA-07: cancelling through the status endpoint frees the slot like the cancel endpoint does",
    async () => {
      const { user: doctorUser, doctor } = await data.createDoctor();
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
        status: ConsultationStatus.SCHEDULED,
      });
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/consultations/${consultation.id}/status`,
        headers: authHeader(doctorUser),
        payload: {
          status: "CANCELLED",
          cancellationReason: "Doctor unavailable",
        },
      });
      expect(res.statusCode).toBe(200);
      const after = await prisma.availabilitySlot.findUniqueOrThrow({
        where: { id: slot.id },
      });
      expect(after.status).toBe(SlotStatus.AVAILABLE);
    },
  );

  knownBug(
    "QA-18: a doctor cannot mark an unpaid booking SCHEDULED",
    async () => {
      const { user: doctorUser, doctor } = await data.createDoctor();
      const patient = await data.createPatient();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { consultation } = await data.createBooking({
        patientId: patient.id,
        doctor,
        slot,
      });
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/consultations/${consultation.id}/status`,
        headers: authHeader(doctorUser),
        payload: { status: "SCHEDULED" },
      });
      expect(res.statusCode).toBe(409);
    },
  );

  knownBug("QA-19: a NO_SHOW consultation cannot be cancelled", async () => {
    const { doctor } = await data.createDoctor();
    const patient = await data.createPatient();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const { consultation } = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      status: ConsultationStatus.NO_SHOW,
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/bookings/${consultation.id}/cancel`,
      headers: authHeader(patient),
      payload: { cancellationReason: "Trying to get a refund" },
    });
    expect(res.statusCode).toBe(409);
  });

  knownBug("QA-15: an unverified doctor's slot cannot be booked", async () => {
    const { doctor } = await data.createDoctor({ verified: false });
    const slot = await data.createSlot({ doctorId: doctor.id });
    const res = await book(await data.createPatient(), slot.id);
    expect(res.statusCode).toBe(409);
  });

  knownBug(
    "QA-16: another user's idempotency key never replays their booking response",
    async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const key = `shared-${uniqueTag()}`;
      data.trackIdempotencyKey(key);
      const [alice, bob] = [
        await data.createPatient(),
        await data.createPatient(),
      ];
      expect((await book(alice, slot.id, key)).statusCode).toBe(201);
      const res = await book(bob, slot.id, key);
      expect(res.headers["x-idempotent-replay"]).not.toBe("true");
      if (res.statusCode === 201)
        expect(res.json().data.consultation.patientId).toBe(bob.id);
    },
  );

  knownBug(
    "QA-17a: parallel requests with the same idempotency key produce one booking and no slot-conflict errors",
    async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const patient = await data.createPatient();
      const key = `par-${uniqueTag()}`;
      data.trackIdempotencyKey(key);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => book(patient, slot.id, key)),
      );
      for (const r of results) {
        const ok =
          r.statusCode === 201 ||
          r.json().errorCode === "IDEMPOTENCY_IN_PROGRESS";
        expect(ok, `unexpected ${r.statusCode} ${r.body.slice(0, 120)}`).toBe(
          true,
        );
      }
      expect(
        await prisma.consultation.count({ where: { slotId: slot.id } }),
      ).toBe(1);
    },
  );

  knownBug(
    "QA-17b: reusing an expired idempotency key for a new booking succeeds",
    async () => {
      const { doctor } = await data.createDoctor();
      const [slotA, slotB] = [
        await data.createSlot({ doctorId: doctor.id }),
        await data.createSlot({
          doctorId: doctor.id,
          startsInMinutes: 3 * 24 * 60,
        }),
      ];
      const patient = await data.createPatient();
      const key = `exp-${uniqueTag()}`;
      data.trackIdempotencyKey(key);
      expect((await book(patient, slotA.id, key)).statusCode).toBe(201);
      await prisma.idempotencyRecord.updateMany({
        where: { key },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const res = await book(patient, slotB.id, key);
      expect(res.statusCode).toBe(201);
    },
  );

  knownBug(
    "QA-20: an unpaid booking whose payment hold has expired no longer blocks the slot",
    async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const { consultation } = await data.createBooking({
        patientId: (await data.createPatient()).id,
        doctor,
        slot,
      });
      await prisma.consultation.update({
        where: { id: consultation.id },
        data: { createdAt: minutesFromNow(-120) },
      });
      const res = await book(await data.createPatient(), slot.id);
      expect(res.statusCode).toBe(201);
    },
  );

  knownBug(
    "QA-24: parallel overlapping slot creation lets exactly one slot through",
    async () => {
      const { user } = await data.createDoctor();
      const base = minutesFromNow(5 * 24 * 60).getTime();
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          app.inject({
            method: "POST",
            url: "/api/v1/availability/",
            headers: authHeader(user),
            payload: {
              startTime: new Date(base + i * 60_000).toISOString(),
              endTime: new Date(base + i * 60_000 + 30 * 60_000).toISOString(),
            },
          }),
        ),
      );
      expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    },
  );

  knownBug("QA-25: a HELD slot cannot be cancelled by the doctor", async () => {
    const { user, doctor } = await data.createDoctor();
    const slot = await data.createSlot({
      doctorId: doctor.id,
      status: SlotStatus.HELD,
    });
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/availability/${slot.id}`,
      headers: authHeader(user),
    });
    expect(res.statusCode).toBe(409);
  });

  knownBug(
    "QA-46: booking references use a cryptographically random 8-character suffix",
    async () => {
      const { doctor } = await data.createDoctor();
      const slot = await data.createSlot({ doctorId: doctor.id });
      const res = await book(await data.createPatient(), slot.id);
      expect(res.json().data.consultation.bookingReference).toMatch(
        /^AMR-\d{8}-[0-9A-HJKMNP-TV-Z]{8}$/,
      );
    },
  );

  knownBug(
    "QA-50: a cancelled slot can be re-opened at the same time",
    async () => {
      const { user } = await data.createDoctor();
      const start = minutesFromNow(6 * 24 * 60);
      const payload = {
        startTime: start.toISOString(),
        endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
      };
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/availability/",
        headers: authHeader(user),
        payload,
      });
      expect(created.statusCode).toBe(201);
      await app.inject({
        method: "DELETE",
        url: `/api/v1/availability/${created.json().data.slot.id}`,
        headers: authHeader(user),
      });
      const reopened = await app.inject({
        method: "POST",
        url: "/api/v1/availability/",
        headers: authHeader(user),
        payload,
      });
      expect(reopened.statusCode).toBe(201);
    },
  );
});
