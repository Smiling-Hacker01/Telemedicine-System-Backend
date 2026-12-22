/** Phase 10: weekly schedule templates and the daily generation job. */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { SlotStatus, Weekday, type User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  MAX_TEMPLATES_PER_DOCTOR,
  ScheduleTemplatesService,
} from "../../src/modules/availability/templates.service.js";
import { weekdayOf } from "../../src/modules/availability/slot-windows.js";
import { expireUnpaidBookings } from "../../src/modules/bookings/booking-maintenance.js";
import { FixedClock } from "../../src/shared/time/clock.js";
import { addDays, zonedDate } from "../../src/shared/utils/timezone.js";
import { buildTestApp } from "../helpers/app.js";
import { authHeader } from "../helpers/auth.js";
import { TestData } from "../helpers/factories.js";

const WEEK = 7 * 24 * 3_600_000;

describe("Phase 10 — schedule templates (integration)", () => {
  const data = new TestData();
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  const call = (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    user?: User,
    payload?: object,
  ) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: user ? authHeader(user) : {},
      payload,
    });

  const slotsOf = (doctorId: string) =>
    prisma.availabilitySlot.findMany({
      where: { doctorId },
      orderBy: { startTime: "asc" },
    });
  const slotById = (id: string) =>
    prisma.availabilitySlot.findUniqueOrThrow({ where: { id } });
  const open = async (doctorId: string) =>
    (await slotsOf(doctorId)).filter((s) => s.status === SlotStatus.AVAILABLE);

  /** Two days ahead in UTC, so every slot of the day is in the future. */
  const soon = addDays(zonedDate(new Date(), "UTC"), 2);
  const weekday = weekdayOf(soon);
  const at = (time: string, date = soon) => `${date}T${time}:00.000Z`;
  /** 09:00-11:00, four slots on each of the two weekdays in the horizon. */
  const body = (over: object = {}) => ({
    weekday,
    startTime: "09:00",
    endTime: "11:00",
    slotDurationMinutes: 30,
    bufferMinutes: 0,
    timezone: "UTC",
    ...over,
  });
  async function doctorWithTemplate(over: object = {}) {
    const { user, doctor } = await data.createDoctor();
    const res = await call("POST", "/availability/templates", user, body(over));
    expect(res.statusCode).toBe(201);
    return {
      user,
      doctor,
      url: `/availability/templates/${res.json().data.template.id}`,
      slots: await slotsOf(doctor.id),
    };
  }

  it("creating one opens two weeks of slots at once, and lists it", async () => {
    const { user, doctor } = await data.createDoctor();
    const res = await call("POST", "/availability/templates", user, body());
    expect(res.statusCode).toBe(201);
    const { template, slots } = res.json().data;
    expect(template).toMatchObject({
      weekday,
      startTime: "09:00",
      endTime: "11:00",
      effectiveFrom: zonedDate(new Date(), "UTC"),
      effectiveTo: null,
    });
    expect(slots).toEqual({
      created: 8,
      reactivated: 0,
      kept: 0,
      skipped: 0,
      withdrawn: 0,
    });
    const rows = await slotsOf(doctor.id);
    const times = ["09:00", "09:30", "10:00", "10:30"];
    expect(rows.map((s) => s.startTime.toISOString())).toEqual([
      ...times.map((t) => at(t)),
      ...times.map((t) => at(t, addDays(soon, 7))),
    ]);
    expect(rows.every((s) => s.templateId === template.id)).toBe(true);

    const list = await call("GET", "/availability/templates", user);
    expect(list.json().data.templates).toEqual([template]);
    const audit = await prisma.auditLog.findFirst({
      where: { actorId: user.id, action: "SCHEDULE_TEMPLATE_CREATED" },
    });
    expect(audit).toMatchObject({
      resourceId: template.id,
      metadata: { created: 8 },
    });
  });

  it("the daily job is idempotent, and adds the new days as time passes", async () => {
    const { doctor } = await doctorWithTemplate();
    const clock = new FixedClock();
    const service = new ScheduleTemplatesService(undefined, clock);
    const run = () => service.generateAll({ onlyDoctorIds: [doctor.id] });

    expect(await run()).toMatchObject({ doctors: 1, failed: 0, created: 0 });
    expect(await slotsOf(doctor.id)).toHaveLength(8);
    clock.advance(WEEK);
    expect(await run()).toMatchObject({ created: 4 });
    // Two workers at once: the schedule lock lets one add and the other keep.
    clock.advance(WEEK);
    const both = await Promise.all([run(), run()]);
    expect(both.map((r) => r.created).sort()).toEqual([0, 4]);
    expect(await slotsOf(doctor.id)).toHaveLength(16);
  });

  it("the job skips deactivated doctors and ended templates, and goes on after a failure", async () => {
    const inactive = await doctorWithTemplate();
    const failing = await doctorWithTemplate();
    const fine = await doctorWithTemplate();
    const ended = await doctorWithTemplate({
      effectiveFrom: "2020-01-01",
      effectiveTo: "2020-12-31",
    });
    const ids = [inactive, failing, fine, ended].map((d) => d.doctor.id);
    await prisma.availabilitySlot.deleteMany({
      where: { doctorId: { in: ids } },
    });
    await prisma.user.update({
      where: { id: inactive.user.id },
      data: { isActive: false },
    });
    const service = new ScheduleTemplatesService();
    const sync = service.sync.bind(service);
    vi.spyOn(service, "sync").mockImplementation(async (tx, t, now) => {
      if (t.doctorId === failing.doctor.id) throw new Error("boom");
      return sync(tx, t, now);
    });
    await expect(
      // One doctor per batch also exercises the paging.
      service.generateAll({ onlyDoctorIds: ids, batchSize: 1 }),
    ).rejects.toThrow("failed for 1 doctor");
    const counts = await Promise.all(
      ids.map(async (id) => (await slotsOf(id)).length),
    );
    expect(counts).toEqual([0, 0, 8, 0]);
  });

  it("a slot the doctor cancelled stays cancelled; one they re-open is theirs", async () => {
    const { user, doctor, url, slots } = await doctorWithTemplate();
    const first = slots[0]!;
    await call("DELETE", `/availability/${first.id}`, user);
    await new ScheduleTemplatesService().generateAll({
      onlyDoctorIds: [doctor.id],
    });
    expect((await slotById(first.id)).status).toBe(SlotStatus.CANCELLED);

    // Not even a change of the template brings the time off back...
    const longer = await call("PATCH", url, user, { endTime: "11:30" });
    expect(longer.json().data.slots).toMatchObject({ created: 2, skipped: 1 });
    expect((await slotById(first.id)).status).toBe(SlotStatus.CANCELLED);

    // ...but the doctor can, and then a template change leaves it alone.
    const again = await call("POST", "/availability", user, {
      startTime: first.startTime.toISOString(),
      endTime: first.endTime.toISOString(),
    });
    expect(again.statusCode).toBe(201);
    await call("DELETE", url, user);
    expect(await slotById(first.id)).toMatchObject({
      status: SlotStatus.AVAILABLE,
      templateId: null,
      cancelledAt: null,
    });
    expect(await open(doctor.id)).toHaveLength(1);
  });

  it("a slot cancelled before the template existed does not block it", async () => {
    const { user, doctor } = await data.createDoctor();
    const manual = await call("POST", "/availability", user, {
      startTime: at("09:00"),
      endTime: at("09:30"),
    });
    await call("DELETE", `/availability/${manual.json().data.slot.id}`, user);
    const res = await call("POST", "/availability/templates", user, body());
    expect(res.json().data.slots).toMatchObject({
      created: 7,
      reactivated: 1,
      skipped: 0,
    });
    expect(await open(doctor.id)).toHaveLength(8);
  });

  it("changing it swaps open slots, never booked ones; a freed one then closes", async () => {
    const { user, url, slots } = await doctorWithTemplate();
    const patient = await data.createPatient();
    const slot = slots[1]!; // 09:30 of the first week
    const booked = await call("POST", "/bookings", patient, {
      slotId: slot.id,
    });
    expect(booked.statusCode).toBe(201);

    // 09:00 and 09:30 leave (one of them is booked); 10:00 and 10:30 stay;
    // 11:00 and 11:30 are new.
    const res = await call("PATCH", url, user, {
      startTime: "10:00",
      endTime: "12:00",
    });
    expect(res.json().data.slots).toEqual({
      created: 4,
      reactivated: 0,
      kept: 4,
      skipped: 0,
      withdrawn: 3,
    });
    expect(await slotById(slot.id)).toMatchObject({
      status: SlotStatus.BOOKED,
      closeOnRelease: true,
    });

    // The doctor no longer works then: a cancellation closes the slot.
    const cancel = await call(
      "POST",
      `/bookings/${booked.json().data.consultation.id}/cancel`,
      patient,
      { cancellationReason: "Can't make it" },
    );
    expect(cancel.statusCode).toBe(200);
    expect(await slotById(slot.id)).toMatchObject({
      status: SlotStatus.CANCELLED,
      closeOnRelease: false,
      cancelledAt: null,
    });

    // Changing back re-opens everything the change withdrew.
    const back = await call("PATCH", url, user, {
      startTime: "09:00",
      endTime: "11:00",
    });
    expect(back.json().data.slots).toMatchObject({
      created: 0,
      reactivated: 4,
      kept: 4,
      withdrawn: 4,
    });
  });

  it("a booked slot that fits again after another change re-opens normally", async () => {
    const { user, doctor, url, slots } = await doctorWithTemplate();
    const patient = await data.createPatient();
    await data.createBooking({
      patientId: patient.id,
      doctor,
      slot: slots[0]!,
    });
    const closing = async () => (await slotById(slots[0]!.id)).closeOnRelease;
    await call("PATCH", url, user, { startTime: "10:00" });
    expect(await closing()).toBe(true);
    await call("PATCH", url, user, { startTime: "09:00" });
    expect(await closing()).toBe(false);
  });

  it("a lapsed booking on a closing slot can't be re-booked; expiry closes the slot", async () => {
    const { user, doctor, url, slots } = await doctorWithTemplate();
    const patient = await data.createPatient();
    const { consultation } = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot: slots[0]!,
      paymentDueAt: new Date(Date.now() - 1000),
    });
    const removed = await call("DELETE", url, user);
    expect(removed.json().data.slots.withdrawn).toBe(7);
    const other = await data.createPatient();
    const res = await call("POST", "/bookings", other, {
      slotId: slots[0]!.id,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().errorCode).toBe("SLOT_UNAVAILABLE");
    expect(
      await expireUnpaidBookings(new Date(), { onlyIds: [consultation.id] }),
    ).toEqual({ expired: 1, skipped: 0 });
    expect(await open(doctor.id)).toHaveLength(0);
  });

  it("skips windows that overlap the doctor's other slots", async () => {
    const { user } = await data.createDoctor();
    await call("POST", "/availability", user, {
      startTime: at("09:15"),
      endTime: at("09:45"),
    });
    const res = await call("POST", "/availability/templates", user, body());
    expect(res.json().data.slots).toMatchObject({ created: 6, skipped: 2 });
  });

  it("generates in the template's zone, across its DST change", async () => {
    const { doctor } = await doctorWithTemplate({
      weekday: Weekday.SUNDAY,
      endTime: "09:30",
      timezone: "America/New_York",
    });
    await prisma.availabilitySlot.deleteMany({
      where: { doctorId: doctor.id },
    });
    const clock = new FixedClock("2027-03-01T00:00:00Z");
    const service = new ScheduleTemplatesService(undefined, clock);
    await service.generateAll({ onlyDoctorIds: [doctor.id] });
    clock.advance(WEEK);
    await service.generateAll({ onlyDoctorIds: [doctor.id] });
    // EST until 14 March 2027, EDT from then on: 09:00 local on both days.
    expect(
      (await slotsOf(doctor.id)).map((s) => s.startTime.toISOString()),
    ).toEqual(["2027-03-07T14:00:00.000Z", "2027-03-14T13:00:00.000Z"]);
  });

  it("refuses invalid, overlapping and too many templates", async () => {
    const { user, doctor, url } = await doctorWithTemplate();
    const post = (over: object) =>
      call("POST", "/availability/templates", user, body(over));
    for (const bad of [
      { startTime: "11:00" }, // ends when it starts
      { endTime: "09:20" }, // not one slot fits
      { effectiveFrom: "2026-02-02", effectiveTo: "2026-02-01" },
      { startTime: "9:00" },
    ]) {
      expect((await post(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const clash = await post({ startTime: "10:30", endTime: "12:00" });
    expect(clash.statusCode).toBe(409);
    expect(url).toContain(clash.json().errors.templateId);

    // A patch is checked with the stored values, and not against itself.
    const patch = (over: object) => call("PATCH", url, user, over);
    expect((await patch({ endTime: "09:10" })).statusCode).toBe(400);
    expect((await patch({ endTime: "10:30" })).statusCode).toBe(200);
    expect(
      (await post({ startTime: "11:00", endTime: "12:00" })).statusCode,
    ).toBe(201);
    expect((await patch({ endTime: "11:30" })).statusCode).toBe(409);

    await prisma.scheduleTemplate.createMany({
      data: Array.from({ length: MAX_TEMPLATES_PER_DOCTOR - 2 }, () => ({
        doctorId: doctor.id,
        weekday,
        startMinute: 0,
        endMinute: 15,
        slotDurationMinutes: 15,
        bufferMinutes: 0,
        timezone: "UTC",
        effectiveFrom: new Date("2020-01-01"),
      })),
    });
    const tooMany = await post({ startTime: "20:00", endTime: "21:00" });
    expect(tooMany.statusCode).toBe(409);
    expect(tooMany.json().detail).toMatch(/at most 50/);
  });

  it("is the doctor's own: others get 401, 403 or 404", async () => {
    const { doctor, url } = await doctorWithTemplate();
    const other = await data.createDoctor();
    const patient = await data.createPatient();
    const patch = { endTime: "12:00" };
    expect((await call("PATCH", url, undefined, patch)).statusCode).toBe(401);
    expect((await call("PATCH", url, patient, patch)).statusCode).toBe(403);
    expect((await call("PATCH", url, other.user, patch)).statusCode).toBe(404);
    expect((await call("DELETE", url, other.user)).statusCode).toBe(404);
    const noProfile = await data.createUser({ role: "DOCTOR" });
    const none = await call("GET", "/availability/templates", noProfile);
    expect(none.json().errorCode).toBe("DOCTOR_PROFILE_REQUIRED");
    expect(await open(doctor.id)).toHaveLength(8);
  });

  it("a booking racing the template's removal: the slot is booked or closed", async () => {
    for (let i = 0; i < 5; i++) {
      const { user, doctor, url, slots } = await doctorWithTemplate();
      const patient = await data.createPatient();
      const [booking, removal] = await Promise.all([
        call("POST", "/bookings", patient, { slotId: slots[0]!.id }),
        call("DELETE", url, user),
      ]);
      expect(removal.statusCode).toBe(200);
      const after = await slotById(slots[0]!.id);
      if (booking.statusCode === 201) {
        expect(after).toMatchObject({
          status: SlotStatus.BOOKED,
          closeOnRelease: true,
        });
      } else {
        expect(booking.json().errorCode).toBe("SLOT_UNAVAILABLE");
        expect(after.status).toBe(SlotStatus.CANCELLED);
      }
      expect(await open(doctor.id)).toHaveLength(0);
    }
  });

  it("the database refuses impossible templates too", async () => {
    const { doctor } = await data.createDoctor();
    for (const bad of [
      { endMinute: 1441 },
      { slotDurationMinutes: 61 },
      { bufferMinutes: -1 },
      { effectiveTo: new Date("2026-01-01") },
    ]) {
      await expect(
        prisma.scheduleTemplate.create({
          data: {
            doctorId: doctor.id,
            weekday,
            startMinute: 600,
            endMinute: 660,
            slotDurationMinutes: 30,
            bufferMinutes: 0,
            timezone: "UTC",
            effectiveFrom: new Date("2026-01-02"),
            ...bad,
          },
        }),
      ).rejects.toThrow(/check/i);
    }
  });
});
