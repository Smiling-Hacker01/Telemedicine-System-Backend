/**
 * Phase 13: notifications — what each booking, payment, reminder, decision
 * and password change sends (in-app, email, SMS), that nothing is sent
 * twice, that a reminder for a cancelled or moved booking is dropped, the
 * user's preferences, and the sweep that re-plans lost jobs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  NotificationType,
  PaymentStatus,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  InlineJobQueue,
  peekJobQueue,
  setJobQueue,
} from "../../src/infrastructure/jobs/job-queue.js";
import { createJobHandlers } from "../../src/infrastructure/jobs/handlers.js";
import { MemoryMailer } from "../../src/infrastructure/email/mailer.js";
import { FixedClock } from "../../src/shared/time/clock.js";
import {
  NotificationsService,
  notificationsService,
  REMINDER_GRACE_MS,
} from "../../src/modules/notifications/notifications.service.js";
import type { NotificationEvent } from "../../src/shared/notifications/events.js";
import {
  authHeader,
  buildTestApp,
  RecordingJobQueue,
  signedWebhook,
  TEST_PASSWORD,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

const HOUR = 3600_000;

describe("Phase 13 — notifications", () => {
  let app: FastifyInstance;
  const data = new TestData();
  const queue = () => peekJobQueue() as RecordingJobQueue;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  beforeEach(() => {
    queue().jobs.length = 0;
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  /** A booking of a fresh patient and doctor, starting in `startsInMinutes`. */
  async function booking(
    opts: {
      startsInMinutes?: number;
      status?: ConsultationStatus;
      paymentStatus?: PaymentStatus;
      phone?: string;
    } = {},
  ) {
    const { user: doctorUser, doctor } = await data.createDoctor({
      firstName: "Vaidya",
      lastName: "Sharma",
    });
    const patient = await data.createUser({
      role: "PATIENT",
      firstName: "Asha",
      lastName: "Kapoor",
      phone: opts.phone,
    });
    const slot = await data.createSlot({
      doctorId: doctor.id,
      startsInMinutes: opts.startsInMinutes ?? 48 * 60,
    });
    const b = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      status: opts.status ?? ConsultationStatus.PENDING_PAYMENT,
      paymentStatus: opts.paymentStatus ?? PaymentStatus.INITIATED,
      ...(opts.paymentStatus === PaymentStatus.SUCCESS
        ? { transactionId: `txn_${uniqueTag()}` }
        : {}),
    });
    return { ...b, patient, doctor, doctorUser, slot };
  }

  const pay = async (consultationId: string, amount = 500) => {
    const signed = signedWebhook({
      event: "payment.succeeded",
      data: {
        consultationId,
        transactionId: `txn_${uniqueTag()}`,
        amount,
        currency: "INR",
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/webhook",
      ...signed,
    });
    expect(res.json().status).toBe("PAYMENT_SUCCESS");
  };

  const events = () =>
    queue()
      .jobs.filter((j) => j.name === "notifications.dispatch")
      .map((j) => ({
        ...(j.payload as NotificationEvent),
        delayMs: j.delayMs,
      }));

  const emails = (to?: string) =>
    queue()
      .jobs.filter((j) => j.name === "email.send")
      .map(
        (j) =>
          j.payload as {
            to: string;
            template: string;
            vars: Record<string, unknown>;
          },
      )
      .filter((e) => !to || e.to === to);

  const inbox = (userId: string) =>
    prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
    });

  /** Runs every queued event once, the way the worker would. */
  async function runQueued(kind?: NotificationEvent["kind"]) {
    const out: Awaited<ReturnType<typeof notificationsService.dispatch>>[] = [];
    for (const e of events()) {
      if (kind && e.kind !== kind) continue;
      const { delayMs: _d, ...event } = e;
      out.push(await notificationsService.dispatch(event as NotificationEvent));
    }
    return out;
  }

  describe("a paid booking", () => {
    it("queues the receipt, the confirmation and two reminders", async () => {
      const b = await booking({ startsInMinutes: 48 * 60 });
      await pay(b.consultation.id);
      const queued = events();
      expect(queued.map((e) => e.kind).sort()).toEqual([
        "booking.confirmed",
        "consultation.reminder",
        "consultation.reminder",
        "payment.receipt",
      ]);
      const reminders = queued.filter(
        (e) => e.kind === "consultation.reminder",
      );
      const start = b.slot.startTime.getTime();
      for (const r of reminders) {
        if (r.kind !== "consultation.reminder") continue;
        const lead = r.lead === "24h" ? 24 * HOUR : HOUR;
        // Delayed until `lead` before the start (allowing for test time).
        expect(Math.abs(Date.now() + r.delayMs! - (start - lead))).toBeLessThan(
          5_000,
        );
        expect(r.startsAt).toBe(b.slot.startTime.toISOString());
      }
    });

    it("sends the patient a confirmation and receipt, the doctor a new-booking notice, once", async () => {
      const b = await booking();
      await pay(b.consultation.id);
      await runQueued("booking.confirmed");
      await runQueued("payment.receipt");

      const patientInbox = await inbox(b.patient.id);
      expect(patientInbox.map((n) => n.type).sort()).toEqual([
        NotificationType.BOOKING_CONFIRMED,
        NotificationType.PAYMENT_RECEIPT,
      ]);
      const confirmed = patientInbox.find(
        (n) => n.type === NotificationType.BOOKING_CONFIRMED,
      )!;
      expect(confirmed.body).toContain("with Dr Vaidya Sharma");
      expect(confirmed.body).toContain(b.consultation.bookingReference);
      expect(confirmed.data).toEqual({
        consultationId: b.consultation.id,
        bookingReference: b.consultation.bookingReference,
      });
      const receipt = patientInbox.find(
        (n) => n.type === NotificationType.PAYMENT_RECEIPT,
      )!;
      expect(receipt.body).toContain("INR 500.00");

      const doctorInbox = await inbox(b.doctorUser.id);
      expect(doctorInbox).toHaveLength(1);
      expect(doctorInbox[0]!.type).toBe(NotificationType.BOOKING_RECEIVED);
      expect(doctorInbox[0]!.body).toContain("Asha Kapoor");

      const sent = emails(b.patient.email);
      expect(sent.map((e) => e.template).sort()).toEqual([
        "booking-confirmed",
        "payment-receipt",
      ]);
      expect(
        sent.find((e) => e.template === "booking-confirmed")!.vars,
      ).toMatchObject({
        firstName: "Asha",
        doctorName: "Dr Vaidya Sharma",
        bookingReference: b.consultation.bookingReference,
        startsAt: b.slot.startTime.toISOString(),
        timeZone: "Asia/Kolkata",
      });
      expect(
        sent.find((e) => e.template === "payment-receipt")!.vars,
      ).toMatchObject({
        amount: "500.00",
        currency: "INR",
      });
      // The doctor gets no email for a new booking.
      expect(emails(b.doctorUser.email)).toEqual([]);

      // Running the same events again (a retry, the sweep) sends nothing new.
      const again = [
        ...(await runQueued("booking.confirmed")),
        ...(await runQueued("payment.receipt")),
      ];
      expect(again).toHaveLength(2);
      for (const o of again) expect(o).toMatchObject({ emails: 0, sms: 0 });
      expect(await inbox(b.patient.id)).toHaveLength(2);
      expect(emails(b.patient.email)).toHaveLength(2);
      expect(patientInbox.every((n) => n.emailQueuedAt !== null)).toBe(true);
    });

    it("a booking that starts within the hour gets no reminders; one in 3 hours gets only the 1-hour one", async () => {
      const soon = await booking({ startsInMinutes: 30 });
      await pay(soon.consultation.id);
      expect(
        events().filter((e) => e.kind === "consultation.reminder"),
      ).toEqual([]);
      queue().jobs.length = 0;
      const later = await booking({ startsInMinutes: 180 });
      await pay(later.consultation.id);
      const reminders = events().filter(
        (e) => e.kind === "consultation.reminder",
      );
      expect(
        reminders.map((r) => r.kind === "consultation.reminder" && r.lead),
      ).toEqual(["1h"]);
    });

    it("a confirmation for a booking cancelled before the job ran is dropped", async () => {
      const b = await booking();
      await pay(b.consultation.id);
      await prisma.consultation.update({
        where: { id: b.consultation.id },
        data: { status: ConsultationStatus.CANCELLED, activeSlotId: null },
      });
      const out = await notificationsService.dispatch({
        kind: "booking.confirmed",
        consultationId: b.consultation.id,
      });
      expect(out).toMatchObject({
        status: "skipped",
        reason: "consultation is CANCELLED",
      });
      expect(await inbox(b.patient.id)).toEqual([]);
    });

    it("a receipt needs a payment that went through", async () => {
      const unpaid = await booking();
      expect(
        await notificationsService.dispatch({
          kind: "payment.receipt",
          paymentId: unpaid.payment.id,
        }),
      ).toMatchObject({ status: "skipped", reason: "payment is INITIATED" });
      expect(
        await notificationsService.dispatch({
          kind: "payment.receipt",
          paymentId: crypto.randomUUID(),
        }),
      ).toMatchObject({ status: "skipped", reason: "payment not found" });
      expect(await inbox(unpaid.patient.id)).toEqual([]);
    });

    it("an admin's payment override confirms the booking and plans reminders, without a receipt", async () => {
      const b = await booking();
      const admin = await data.createAdmin();
      const res = await app.inject({
        method: "PATCH",
        url: `/api/v1/consultations/${b.consultation.id}/status`,
        headers: authHeader(admin),
        payload: {
          status: "SCHEDULED",
          overrideReason: "Paid at the clinic desk",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(
        events()
          .map((e) => e.kind)
          .sort(),
      ).toEqual([
        "booking.confirmed",
        "consultation.reminder",
        "consultation.reminder",
      ]);
    });
  });

  describe("preferences", () => {
    it("an email turned off still leaves the in-app notification", async () => {
      const b = await booking();
      const res = await app.inject({
        method: "PATCH",
        url: "/api/v1/notifications/preferences",
        headers: authHeader(b.patient),
        payload: { bookingEmail: false, timeZone: "America/New_York" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.preferences).toEqual({
        bookingEmail: false,
        paymentEmail: true,
        reminderEmail: true,
        reminderSms: false,
        timeZone: "America/New_York",
      });
      await pay(b.consultation.id);
      await runQueued("booking.confirmed");
      await runQueued("payment.receipt");
      expect((await inbox(b.patient.id)).map((n) => n.type).sort()).toEqual([
        NotificationType.BOOKING_CONFIRMED,
        NotificationType.PAYMENT_RECEIPT,
      ]);
      const sent = emails(b.patient.email);
      expect(sent.map((e) => e.template)).toEqual(["payment-receipt"]);
      // Times are written in the user's zone.
      expect(sent[0]!.vars.timeZone).toBe("America/New_York");
    });

    it("validates changes and needs a phone number for text reminders", async () => {
      const noPhone = await data.createPatient();
      const patch = (payload: unknown, user: User = noPhone) =>
        app.inject({
          method: "PATCH",
          url: "/api/v1/notifications/preferences",
          headers: authHeader(user),
          payload: payload as Record<string, unknown>,
        });
      expect((await patch({})).statusCode).toBe(400);
      expect((await patch({ timeZone: "Mars/Olympus" })).statusCode).toBe(400);
      expect((await patch({ bookingEmail: "no" })).statusCode).toBe(400);
      expect((await patch({ pushEnabled: true })).statusCode).toBe(400);
      const sms = await patch({ reminderSms: true });
      expect(sms.statusCode).toBe(422);
      const withPhone = await data.createUser({
        role: "PATIENT",
        phone: "+919876543210",
      });
      expect((await patch({ reminderSms: true }, withPhone)).statusCode).toBe(
        200,
      );
      // A null time zone goes back to the default.
      const reset = await patch({ timeZone: null }, withPhone);
      expect(reset.json().data.preferences.timeZone).toBeNull();

      const get = await app.inject({
        method: "GET",
        url: "/api/v1/notifications/preferences",
        headers: authHeader(noPhone),
      });
      expect(get.json().data.preferences).toMatchObject({
        bookingEmail: true,
        reminderSms: false,
        timeZone: null,
      });
      const anonymous = await app.inject({
        method: "GET",
        url: "/api/v1/notifications/preferences",
      });
      expect(anonymous.statusCode).toBe(401);
    });
  });

  describe("reminders", () => {
    it("go to both parties, by email, and by SMS to whoever asked for it", async () => {
      const b = await booking({ phone: "+919812345678" });
      await pay(b.consultation.id);
      await notificationsService.updatePreferences(b.patient.id, {
        reminderSms: true,
      });
      queue().jobs.length = 0;
      const out = await notificationsService.dispatch({
        kind: "consultation.reminder",
        consultationId: b.consultation.id,
        startsAt: b.slot.startTime.toISOString(),
        lead: "1h",
      });
      expect(out).toMatchObject({
        status: "sent",
        notifications: 2,
        emails: 2,
        sms: 1,
      });
      const [n] = await inbox(b.patient.id);
      expect(n).toMatchObject({
        type: NotificationType.CONSULTATION_REMINDER,
        title: "Consultation in about an hour",
      });
      expect(n!.smsQueuedAt).not.toBeNull();
      const sms = queue().jobs.filter((j) => j.name === "sms.send");
      expect(sms).toHaveLength(1);
      const body = sms[0]!.payload as { to: string; body: string };
      expect(body.to).toBe("+919812345678");
      // No names in a text message.
      expect(body.body).toContain(b.consultation.bookingReference);
      expect(body.body).not.toContain("Sharma");
      expect(emails(b.doctorUser.email)[0]!.vars).toMatchObject({
        withName: "Asha Kapoor",
        lead: "1h",
      });

      // A retried reminder sends no second email or text.
      expect(
        await notificationsService.dispatch({
          kind: "consultation.reminder",
          consultationId: b.consultation.id,
          startsAt: b.slot.startTime.toISOString(),
          lead: "1h",
        }),
      ).toMatchObject({ status: "sent", emails: 0, sms: 0 });
    });

    it("is dropped for a booking that was cancelled, moved or has started", async () => {
      const b = await booking();
      await pay(b.consultation.id);
      const event = {
        kind: "consultation.reminder" as const,
        consultationId: b.consultation.id,
        startsAt: b.slot.startTime.toISOString(),
        lead: "24h" as const,
      };
      const moved = await notificationsService.dispatch({
        ...event,
        startsAt: new Date(b.slot.startTime.getTime() + HOUR).toISOString(),
      });
      expect(moved).toMatchObject({
        status: "skipped",
        reason: "booking was moved",
      });

      const late = new NotificationsService(
        new FixedClock(b.slot.startTime.getTime() + 1),
      );
      expect(await late.dispatch(event)).toMatchObject({
        status: "skipped",
        reason: "already started",
      });

      await prisma.consultation.update({
        where: { id: b.consultation.id },
        data: { status: ConsultationStatus.CANCELLED, activeSlotId: null },
      });
      expect(await notificationsService.dispatch(event)).toMatchObject({
        status: "skipped",
        reason: "consultation is CANCELLED",
      });
      const gone = await notificationsService.dispatch({
        ...event,
        consultationId: crypto.randomUUID(),
      });
      expect(gone.reason).toBe("consultation not found");
      expect(await inbox(b.patient.id)).toEqual([]);
    });

    it("an account that was deactivated gets nothing", async () => {
      const b = await booking();
      await pay(b.consultation.id);
      await prisma.user.update({
        where: { id: b.patient.id },
        data: { isActive: false },
      });
      queue().jobs.length = 0;
      const out = await notificationsService.dispatch({
        kind: "consultation.reminder",
        consultationId: b.consultation.id,
        startsAt: b.slot.startTime.toISOString(),
        lead: "24h",
      });
      expect(out.notifications).toBe(1); // the doctor's
      expect(await inbox(b.patient.id)).toEqual([]);
      expect(emails(b.patient.email)).toEqual([]);
    });
  });

  describe("cancelling and moving", () => {
    it("a cancelled paid booking tells both parties, mentions the refund, and removes its reminders", async () => {
      const b = await booking();
      await pay(b.consultation.id);
      const reminderIds = queue()
        .jobs.filter(
          (j) =>
            j.name === "notifications.dispatch" &&
            (j.payload as NotificationEvent).kind === "consultation.reminder",
        )
        .map((j) => j.id);
      expect(reminderIds).toHaveLength(2);

      const res = await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${b.consultation.id}/cancel`,
        headers: authHeader(b.patient),
        payload: { cancellationReason: "Feeling better" },
      });
      expect(res.statusCode).toBe(200);
      const ids = queue().jobs.map((j) => j.id);
      for (const id of reminderIds) expect(ids).not.toContain(id);
      const cancelled = events().find((e) => e.kind === "booking.cancelled");
      expect(cancelled).toMatchObject({ notifyDoctor: true });

      await runQueued("booking.cancelled");
      const [p] = await inbox(b.patient.id).then((n) =>
        n.filter((x) => x.type === NotificationType.BOOKING_CANCELLED),
      );
      expect(p!.body).toContain("refunded");
      const [d] = await inbox(b.doctorUser.id).then((n) =>
        n.filter((x) => x.type === NotificationType.BOOKING_CANCELLED),
      );
      expect(d!.body).not.toContain("refunded");
      expect(
        emails(b.patient.email).find((e) => e.template === "booking-cancelled")!
          .vars.refundPending,
      ).toBe(true);
      expect(
        emails(b.doctorUser.email).find(
          (e) => e.template === "booking-cancelled",
        )!.vars.refundPending,
      ).toBe(false);
    });

    it("a cancellation notice for a booking that was not cancelled is dropped", async () => {
      const b = await booking();
      await pay(b.consultation.id);
      const out = await notificationsService.dispatch({
        kind: "booking.cancelled",
        consultationId: b.consultation.id,
        notifyDoctor: true,
      });
      expect(out).toMatchObject({ status: "skipped" });
      expect(out.reason).toMatch(/^consultation is (?!CANCELLED)/);
      const kinds = (await inbox(b.patient.id)).map((n) => n.type);
      expect(kinds).not.toContain(NotificationType.BOOKING_CANCELLED);
    });

    it("an unpaid booking that is cancelled tells only the patient", async () => {
      const b = await booking();
      await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${b.consultation.id}/cancel`,
        headers: authHeader(b.patient),
        payload: { cancellationReason: "Changed my mind" },
      });
      expect(
        events().find((e) => e.kind === "booking.cancelled"),
      ).toMatchObject({
        notifyDoctor: false,
      });
      await runQueued("booking.cancelled");
      expect(await inbox(b.doctorUser.id)).toEqual([]);
      expect((await inbox(b.patient.id)).map((n) => n.type)).toEqual([
        NotificationType.BOOKING_CANCELLED,
      ]);
    });

    it("a rescheduled booking drops the old reminders, plans new ones and tells both parties", async () => {
      const b = await booking();
      await pay(b.consultation.id);
      const old = queue()
        .jobs.filter((j) => j.name === "notifications.dispatch")
        .map((j) => j.id)
        .filter((id) => id.startsWith("notify.reminder."));
      expect(old).toHaveLength(2);
      const next = await data.createSlot({
        doctorId: b.doctor.id,
        startsInMinutes: 72 * 60,
      });
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/bookings/${b.consultation.id}/reschedule`,
        headers: authHeader(b.patient),
        payload: { newSlotId: next.id },
      });
      expect(res.statusCode).toBe(200);
      const ids = queue().jobs.map((j) => j.id);
      for (const id of old) expect(ids).not.toContain(id);
      const fresh = events().filter((e) => e.kind === "consultation.reminder");
      expect(fresh).toHaveLength(2);
      for (const r of fresh) {
        expect(r.kind === "consultation.reminder" && r.startsAt).toBe(
          next.startTime.toISOString(),
        );
      }
      await runQueued("booking.rescheduled");
      const p = (await inbox(b.patient.id)).find(
        (n) => n.type === NotificationType.BOOKING_RESCHEDULED,
      )!;
      expect(p.data).toMatchObject({ startsAt: next.startTime.toISOString() });
      expect(
        (await inbox(b.doctorUser.id)).some(
          (n) => n.type === NotificationType.BOOKING_RESCHEDULED,
        ),
      ).toBe(true);
      expect(emails(b.patient.email).map((e) => e.template)).toContain(
        "booking-rescheduled",
      );
      // A notice for the earlier time, delivered late, is dropped.
      const stale = await notificationsService.dispatch({
        kind: "booking.rescheduled",
        consultationId: b.consultation.id,
        startsAt: b.slot.startTime.toISOString(),
      });
      expect(stale).toMatchObject({
        status: "skipped",
        reason: "moved again since",
      });
    });
  });

  describe("account notices", () => {
    it("a verification decision becomes an in-app notice (the email goes out with the decision)", async () => {
      const { doctor, user } = await data.createDoctor({ verified: false });
      const request = await data.createSubmittedRequest(doctor);
      const admin = await data.createAdmin();
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/admin/verification-requests/${request.id}/reject`,
        headers: authHeader(admin),
        payload: { reason: "The licence scan is unreadable" },
      });
      expect(res.statusCode).toBe(200);
      expect(events()).toEqual([
        expect.objectContaining({
          kind: "verification.decided",
          doctorId: doctor.id,
          outcome: "REJECTED",
          ref: request.id,
        }),
      ]);
      await runQueued();
      const [n] = await inbox(user.id);
      expect(n).toMatchObject({
        type: NotificationType.VERIFICATION_DECISION,
        title: "Verification needs changes",
      });
      // Only the decision's own email, not a second one from the notice.
      expect(emails(user.email).map((e) => e.template)).toEqual([
        "doctor-verification-rejected",
      ]);
    });

    it("a password change leaves an in-app notice besides the security email", async () => {
      const patient = await data.createPatient();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/change-password",
        headers: authHeader(patient),
        payload: {
          currentPassword: TEST_PASSWORD,
          newPassword: "Phase13-New-Pass-1",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(events()).toEqual([
        expect.objectContaining({
          kind: "password.changed",
          userId: patient.id,
        }),
      ]);
      await runQueued();
      const [n] = await inbox(patient.id);
      expect(n!.type).toBe(NotificationType.PASSWORD_CHANGED);
      expect(emails(patient.email).map((e) => e.template)).toEqual([
        "password-changed",
      ]);
    }, 45_000);
  });

  describe("the inbox", () => {
    async function seeded() {
      const user = await data.createPatient();
      for (let i = 0; i < 3; i++) {
        await prisma.notification.create({
          data: {
            userId: user.id,
            type: NotificationType.PAYMENT_RECEIPT,
            title: `n${i}`,
            body: "b",
            data: { paymentId: `p${i}` },
            dedupeKey: `test:${i}`,
            createdAt: new Date(Date.now() - (3 - i) * 1000),
          },
        });
      }
      return user;
    }
    const get = (url: string, user: User) =>
      app.inject({ method: "GET", url, headers: authHeader(user) });
    const post = (url: string, user: User) =>
      app.inject({ method: "POST", url, headers: authHeader(user) });

    it("lists newest first, counts and marks unread", async () => {
      const user = await seeded();
      const list = await get("/api/v1/notifications?limit=2", user);
      expect(list.statusCode).toBe(200);
      expect(list.json().meta).toMatchObject({ total: 3, totalPages: 2 });
      const [first] = list.json().data;
      expect(first).toMatchObject({
        title: "n2",
        read: false,
        readAt: null,
        data: { paymentId: "p2" },
      });
      expect(
        (await get("/api/v1/notifications/unread-count", user)).json().data,
      ).toEqual({
        unread: 3,
      });

      const read = await post(`/api/v1/notifications/${first.id}/read`, user);
      expect(read.json().data.notification.read).toBe(true);
      const readAt = read.json().data.notification.readAt;
      // Reading it again keeps the first time.
      const again = await post(`/api/v1/notifications/${first.id}/read`, user);
      expect(again.json().data.notification.readAt).toBe(readAt);
      const unread = await get("/api/v1/notifications?unread=true", user);
      expect(unread.json().data.map((n: { title: string }) => n.title)).toEqual(
        ["n1", "n0"],
      );

      const all = await post("/api/v1/notifications/read-all", user);
      expect(all.json().data).toEqual({ marked: 2 });
      expect(
        (await post("/api/v1/notifications/read-all", user)).json().data,
      ).toEqual({
        marked: 0,
      });
      expect(
        (await get("/api/v1/notifications/unread-count", user)).json().data
          .unread,
      ).toBe(0);
    });

    it("another user's notification is a 404 and stays unread", async () => {
      const owner = await seeded();
      const other = await data.createPatient();
      const [n] = await inbox(owner.id);
      const res = await post(`/api/v1/notifications/${n!.id}/read`, other);
      expect(res.statusCode).toBe(404);
      expect(
        (await prisma.notification.findUniqueOrThrow({ where: { id: n!.id } }))
          .readAt,
      ).toBeNull();
      expect(
        (await get("/api/v1/notifications", other)).json().meta.total,
      ).toBe(0);
      expect(
        (await post(`/api/v1/notifications/not-a-uuid/read`, other)).statusCode,
      ).toBe(400);
    });
  });

  describe("the sweep", () => {
    it("re-plans reminders the queue lost, sends a missed one within the grace, and receipts nobody got", async () => {
      const b = await booking({ startsInMinutes: 23 * 60 });
      await pay(b.consultation.id);
      queue().jobs.length = 0; // the queue lost everything

      const sweep = await notificationsService.sweep();
      expect(sweep.reminders).toBeGreaterThanOrEqual(1);
      // Paid less than 2 minutes ago: its own job may still be running.
      expect(
        events().filter(
          (e) => e.kind === "payment.receipt" && e.paymentId === b.payment.id,
        ),
      ).toEqual([]);
      const mine = events().filter(
        (e) => "consultationId" in e && e.consultationId === b.consultation.id,
      );
      // 24h reminder: 1 hour late, beyond the grace: not sent. 1h: planned.
      expect(
        mine.map((e) => e.kind === "consultation.reminder" && e.lead),
      ).toEqual(["1h"]);

      // 29 minutes after the 24h reminder was due (within the grace): sent now.
      const start = b.slot.startTime.getTime();
      const grace = new NotificationsService(
        new FixedClock(start - 24 * HOUR + REMINDER_GRACE_MS - 60_000),
      );
      queue().jobs.length = 0;
      await grace.sweep();
      const late = events().find(
        (e) =>
          e.kind === "consultation.reminder" &&
          e.consultationId === b.consultation.id &&
          e.lead === "24h",
      );
      expect(late?.delayMs).toBe(0);

      // A receipt the patient never got, for a payment 10 minutes old.
      await prisma.payment.update({
        where: { id: b.payment.id },
        data: { paidAt: new Date(Date.now() - 10 * 60_000) },
      });
      queue().jobs.length = 0;
      expect(
        (await notificationsService.sweep()).receipts,
      ).toBeGreaterThanOrEqual(1);
      expect(events()).toContainEqual(
        expect.objectContaining({
          kind: "payment.receipt",
          paymentId: b.payment.id,
        }),
      );
      await runQueued("payment.receipt");
      queue().jobs.length = 0;
      await notificationsService.sweep();
      expect(
        events().filter(
          (e) => e.kind === "payment.receipt" && e.paymentId === b.payment.id,
        ),
      ).toEqual([]);
    });

    it("deletes notifications past retention and keeps the rest", async () => {
      const user = await data.createPatient();
      const make = (key: string, daysAgo: number) =>
        prisma.notification.create({
          data: {
            userId: user.id,
            type: NotificationType.PASSWORD_CHANGED,
            title: "t",
            body: "b",
            dedupeKey: key,
            createdAt: new Date(Date.now() - daysAgo * 24 * HOUR),
          },
        });
      await make("old", 181);
      await make("recent", 179);
      // More than one delete batch (5000) of expired rows.
      const createdAt = new Date(Date.now() - 400 * 24 * HOUR);
      await prisma.notification.createMany({
        data: Array.from({ length: 5001 }, (_, i) => ({
          userId: user.id,
          type: NotificationType.PASSWORD_CHANGED,
          title: "t",
          body: "b",
          dedupeKey: `bulk-${i}`,
          createdAt,
        })),
      });
      expect(await notificationsService.deleteExpired()).toBeGreaterThan(5001);
      expect((await inbox(user.id)).map((n) => n.dedupeKey)).toEqual([
        "recent",
      ]);
    });
  });

  describe("through the job queue", () => {
    it("a bad event goes to the dead letters at once; a good one is delivered with its email", async () => {
      const mailer = new MemoryMailer();
      const recording = queue();
      const inline = new InlineJobQueue(
        createJobHandlers({
          mailer,
          sms: { send: async () => ({ id: "s" }) },
          runBookingMaintenance: async () => 0,
          cleanupExpiredUploads: async () => 0,
          cleanupStaleTokens: async () => 0,
          generateSlots: async () => 0,
          closeVideoRoom: async () => 0,
          submitRefund: async () => 0,
          issueInvoice: async () => 0,
          sweepPayments: async () => 0,
          dispatchNotification: (e) => notificationsService.dispatch(e),
          sweepNotifications: () => notificationsService.sweep(),
        }),
      );
      setJobQueue(inline);
      try {
        await expect(
          inline.enqueue("notifications.dispatch", {
            kind: "payment.receipt",
          } as never),
        ).rejects.toThrow();
        const b = await booking({
          status: ConsultationStatus.SCHEDULED,
          paymentStatus: PaymentStatus.SUCCESS,
        });
        await inline.enqueue("notifications.dispatch", {
          kind: "booking.confirmed",
          consultationId: b.consultation.id,
        });
        expect(inline.deadLetters).toEqual([]);
        expect(mailer.sent.map((m) => m.to)).toEqual([b.patient.email]);
        expect(mailer.sent[0]!.subject).toBe("Your consultation is booked");
      } finally {
        setJobQueue(recording);
      }
    });
  });
});
