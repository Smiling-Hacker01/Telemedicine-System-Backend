/**
 * End-to-end journeys (plan Section 5). Each journey uses only the public HTTP
 * API. They are filled in as the phases that enable them land, and must stay
 * green from then on.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  accessTokenFor,
  authHeader,
  buildTestApp,
  lastEmailedToken,
  RecordingJobQueue,
  recordedEmails,
  signedWebhook,
  TEST_PASSWORD,
  TestData,
  totpFor,
  uniqueTag,
  webhookSignature,
} from "../helpers/index.js";
import { expireUnpaidBookings } from "../../src/modules/bookings/booking-maintenance.js";
import { invoicesService } from "../../src/modules/payments/invoices.service.js";
import { refundsService } from "../../src/modules/payments/refunds.service.js";
import { readQr } from "../helpers/pdf.js";
import { bringVisitForward } from "../helpers/visit-time.js";
import { deleteStoredObjects, uploadPdf } from "../helpers/storage.js";
import {
  livekit,
  sendCallEvent,
  validateRoomToken,
} from "../helpers/livekit.js";
import { getObjectStorage } from "../../src/infrastructure/storage/object-storage.js";
import { peekJobQueue } from "../../src/infrastructure/jobs/job-queue.js";
import { notificationsService } from "../../src/modules/notifications/notifications.service.js";
import type { NotificationEvent } from "../../src/shared/notifications/events.js";

describe("E2E journeys", () => {
  let app: FastifyInstance;
  const data = new TestData();

  const call = (
    method: "GET" | "POST" | "PATCH",
    url: string,
    opts: {
      payload?: unknown;
      token?: string;
      headers?: Record<string, string>;
    } = {},
  ) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      payload: opts.payload as object | undefined,
      headers: {
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
    });

  /** Follows the link in the verification email, as the user would. */
  const confirmEmail = async (email: string) => {
    const res = await call("POST", "/auth/verify-email", {
      payload: { token: lastEmailedToken(email, "email-verification") },
    });
    expect(res.statusCode).toBe(200);
  };
  const uploaders = new Set<string>();

  beforeAll(async () => {
    await getObjectStorage().ensureBucket();
    app = await buildTestApp();
  });

  afterAll(async () => {
    await deleteStoredObjects([...uploaders]);
    await data.cleanup();
    await app.close();
  });

  it("J1 patient happy path: register → search → book → pay (sandbox) → consult → prescription → read with signatureValid", async () => {
    const specialty = `J1Spec${uniqueTag()}`;
    const { user: doctorUser, doctor } = await data.createDoctor({
      fee: 600,
      specialties: [specialty],
      lastName: "Vaidya",
    });
    const slot = await data.createSlot({ doctorId: doctor.id });
    const doctorToken = accessTokenFor(doctorUser);

    // Register.
    const j1Email = `j1.${uniqueTag()}@test.divish.local`;
    const reg = await call("POST", "/auth/register", {
      payload: {
        email: j1Email,
        password: "J1-Journey-Pass1",
        firstName: "Jaya",
        lastName: "One",
      },
    });
    expect(reg.statusCode).toBe(201);
    data.trackUser(reg.json().data.user.id);
    const patient = reg.json().data.tokens.accessToken as string;

    // Search: the public card, no contact details.
    const found = await call("GET", `/search/doctors?specialty=${specialty}`);
    expect(found.json().data).toEqual([
      expect.objectContaining({
        id: doctor.id,
        lastName: "Vaidya",
        consultationFee: "600.00",
      }),
    ]);
    expect(found.body).not.toContain(doctorUser.email);

    // Booking needs a verified email (Phase 9); the link fixes that at once.
    const early = await call("POST", "/bookings", {
      token: patient,
      payload: { slotId: slot.id, notes: "Acidity after meals" },
    });
    expect(early.statusCode).toBe(403);
    expect(early.json().errorCode).toBe("EMAIL_NOT_VERIFIED");
    await confirmEmail(j1Email);

    // Book with a reason for the visit, then pay through the sandbox.
    const booked = await call("POST", "/bookings", {
      token: patient,
      payload: { slotId: slot.id, notes: "Acidity after meals" },
    });
    expect(booked.statusCode).toBe(201);
    const id = booked.json().data.consultation.id;
    const intent = await call("POST", "/payments/initiate", {
      token: patient,
      payload: { consultationId: id },
    });
    expect(intent.json().data).toMatchObject({ amount: "600.00" });
    const paid = await call(
      "POST",
      intent.json().data.sandboxCompleteUrl.replace("/api/v1", ""),
      { token: patient, payload: { outcome: "success" } },
    );
    expect(paid.json().status).toBe("PAYMENT_SUCCESS");

    // The day of the visit: start, clinical notes, prescription, complete.
    await bringVisitForward(id);
    const start = await call("PATCH", `/consultations/${id}/status`, {
      token: doctorToken,
      payload: { status: "IN_PROGRESS" },
    });
    expect(start.statusCode).toBe(200);
    expect(start.json().data.consultation.notes).toBe("Acidity after meals");
    const notes = await call("PATCH", `/consultations/${id}/notes`, {
      token: doctorToken,
      payload: { clinicalNotes: "Pitta aggravation; diet advice given" },
    });
    expect(notes.statusCode).toBe(200);
    const issued = await call("POST", "/prescriptions", {
      token: doctorToken,
      payload: {
        consultationId: id,
        diagnosis: "Amlapitta",
        medications: [
          {
            name: "Avipattikar Churna",
            dosage: "1 tsp",
            frequency: "Before meals",
            durationDays: 14,
          },
        ],
        advice: "Avoid spicy food",
      },
    });
    expect(issued.statusCode).toBe(201);
    expect(issued.json().data.prescription.version).toBe(1);
    const done = await call("PATCH", `/consultations/${id}/status`, {
      token: doctorToken,
      payload: { status: "COMPLETED" },
    });
    expect(done.json().data.consultation.status).toBe("COMPLETED");

    // The patient reads everything back, verified.
    const consultation = await call("GET", `/consultations/${id}`, {
      token: patient,
    });
    expect(consultation.json().data.consultation).toMatchObject({
      status: "COMPLETED",
      hasPrescription: true,
      notes: "Acidity after meals",
      clinicalNotes: "Pitta aggravation; diet advice given",
      payment: expect.objectContaining({ status: "SUCCESS" }),
    });
    const rx = await call("GET", `/prescriptions/consultation/${id}`, {
      token: patient,
    });
    expect(rx.json().data.prescription).toMatchObject({
      diagnosis: "Amlapitta",
      advice: "Avoid spicy food",
      signatureValid: true,
    });
  });
  it("J2 cancel and rebook: book → pay (failure, retry, success) → cancel → refund pending → refund processed → second patient books the same slot", async () => {
    // Doctor verification is an admin step (J4); start from a verified doctor.
    const { doctor } = await data.createDoctor({ fee: 750 });
    const slot = await data.createSlot({ doctorId: doctor.id });
    const register = async (tag: string) => {
      const email = `j2.${tag}.${uniqueTag()}@test.divish.local`;
      const res = await call("POST", "/auth/register", {
        payload: {
          email,
          password: "J2-Journey-Pass1",
          firstName: "Jay",
          lastName: "Two",
        },
      });
      expect(res.statusCode).toBe(201);
      data.trackUser(res.json().data.user.id);
      await confirmEmail(email);
      return res.json().data.tokens.accessToken as string;
    };
    const alice = await register("a");
    const bob = await register("b");
    const book = (token: string) =>
      call("POST", "/bookings", {
        token,
        payload: { slotId: slot.id, consultationType: "VIDEO" },
      });
    const poll = async (id: string) =>
      (
        await call("GET", `/payments/consultation/${id}`, { token: alice })
      ).json().data.payment;

    const booked = await book(alice);
    expect(booked.statusCode).toBe(201);
    const id = booked.json().data.consultation.id;

    // Checkout, a declined card, then a successful retry.
    const intent = await call("POST", "/payments/initiate", {
      token: alice,
      payload: { consultationId: id },
    });
    expect(intent.json().data).toMatchObject({
      status: "PENDING",
      amount: "750.00",
    });
    const sandbox = intent
      .json()
      .data.sandboxCompleteUrl.replace("/api/v1", "");
    const declined = await call("POST", sandbox, {
      token: alice,
      payload: { outcome: "failure", failureReason: "Card declined" },
    });
    expect(declined.json().status).toBe("PAYMENT_FAILED");
    expect(await poll(id)).toMatchObject({
      status: "FAILED",
      failureReason: "Card declined",
    });
    const retry = await call("POST", "/payments/initiate", {
      token: alice,
      payload: { consultationId: id },
    });
    expect(retry.json().data.status).toBe("PENDING");
    expect(
      (
        await call("POST", sandbox, {
          token: alice,
          payload: { outcome: "success" },
        })
      ).json().status,
    ).toBe("PAYMENT_SUCCESS");
    expect(await poll(id)).toMatchObject({
      status: "SUCCESS",
      consultationStatus: "SCHEDULED",
      failureReason: null,
    });

    // While booked and paid, nobody else can take the slot.
    expect((await book(bob)).json().errorCode).toBe("SLOT_UNAVAILABLE");

    // Cancel, then the provider confirms the refund.
    const cancelled = await call("POST", `/bookings/${id}/cancel`, {
      token: alice,
      payload: { cancellationReason: "Feeling better now" },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(await poll(id)).toMatchObject({
      status: "REFUND_PENDING",
      consultationStatus: "CANCELLED",
    });
    expect(
      (
        await call("POST", sandbox, {
          token: alice,
          payload: { outcome: "refund" },
        })
      ).json().status,
    ).toBe("REFUND_PROCESSED");
    expect(await poll(id)).toMatchObject({ status: "REFUNDED" });

    // The slot is free again.
    expect((await book(bob)).statusCode).toBe(201);
  });
  it("J3 abandoned payment: book → no payment → hold expires (fake clock) → slot free → rebook", async () => {
    // Doctor verification is an admin step (J4, Phase 6); start from a verified doctor.
    const { doctor } = await data.createDoctor();
    const slot = await data.createSlot({ doctorId: doctor.id });
    const register = async (tag: string) => {
      const email = `j3.${tag}.${uniqueTag()}@test.divish.local`;
      const res = await call("POST", "/auth/register", {
        payload: {
          email,
          password: "J3-Journey-Pass1",
          firstName: "Jay",
          lastName: "Three",
        },
      });
      expect(res.statusCode).toBe(201);
      data.trackUser(res.json().data.user.id);
      await confirmEmail(email);
      return res.json().data.tokens.accessToken as string;
    };
    const first = await register("a");
    const second = await register("b");

    // Patient A books and walks away without paying.
    const booked = await call("POST", "/bookings", {
      token: first,
      payload: { slotId: slot.id, consultationType: "VIDEO" },
    });
    expect(booked.statusCode).toBe(201);
    const { id, paymentDueAt } = booked.json().data.consultation;
    expect(paymentDueAt).toBeTruthy();

    // While the hold lasts, the slot is taken.
    const early = await call("POST", "/bookings", {
      token: second,
      payload: { slotId: slot.id, consultationType: "VIDEO" },
    });
    expect(early.json().errorCode).toBe("SLOT_UNAVAILABLE");

    // Fake clock: run the expiry job as of one second after the hold ends.
    // Only this booking is in scope, so other test files are unaffected.
    const due = new Date(paymentDueAt).getTime();
    const { expired } = await expireUnpaidBookings(new Date(due + 1000), {
      onlyIds: [id],
    });
    expect(expired).toBe(1);

    const seen = await call("GET", `/bookings/${id}`, { token: first });
    expect(seen.json().data.consultation).toMatchObject({
      status: "CANCELLED",
      cancellationReason: "Payment was not completed in time",
      cancelledBy: null,
    });
    const open = await call(
      "GET",
      `/availability?doctorId=${doctor.id}&status=AVAILABLE`,
    );
    expect(open.json().data.map((s: { id: string }) => s.id)).toContain(
      slot.id,
    );

    // Patient B can now book it.
    const rebooked = await call("POST", "/bookings", {
      token: second,
      payload: { slotId: slot.id, consultationType: "VIDEO" },
    });
    expect(rebooked.statusCode).toBe(201);
  });
  it("J4 doctor onboarding: register → verify email → profile → submit credentials → admin approves → badge → visible in search", async () => {
    const email = `j4.${uniqueTag()}@test.divish.local`;
    const specialty = `J4Spec${uniqueTag()}`;
    const reg = await call("POST", "/auth/register", {
      payload: {
        email,
        password: "J4-Journey-Pass1",
        firstName: "Asha",
        lastName: "Four",
        role: "DOCTOR",
      },
    });
    expect(reg.statusCode).toBe(201);
    const userId = reg.json().data.user.id as string;
    data.trackUser(userId);
    uploaders.add(userId);
    const token = reg.json().data.tokens.accessToken as string;
    const bearer = `Bearer ${token}`;

    // Profile: not verified, so not public and not in search.
    const profile = await call("POST", "/doctors/profile", {
      token,
      payload: {
        licenseNumber: `J4-LIC-${uniqueTag()}`,
        specialties: [specialty],
        experienceYears: 8,
        consultationFee: 900,
      },
    });
    expect(profile.statusCode).toBe(201);
    const doctorId = profile.json().data.doctor.id as string;
    expect(profile.json().data.doctor.isVerified).toBe(false);
    expect((await call("GET", `/doctors/${doctorId}`)).statusCode).toBe(404);

    // Credentials: three documents and the registration details.
    const [licenseFileId, degreeFileId, governmentIdFileId] = [
      await uploadPdf(app, bearer, { filename: "licence.pdf" }),
      await uploadPdf(app, bearer, { filename: "degree.pdf" }),
      await uploadPdf(app, bearer, { filename: "aadhaar.pdf" }),
    ];
    const draft = await call("POST", "/doctors/me/verification-requests", {
      token,
      payload: {
        registrationCouncil: "Central Council of Indian Medicine",
        registrationYear: 2015,
        licenseFileId,
        degreeFileId,
        governmentIdFileId,
      },
    });
    expect(draft.statusCode).toBe(201);
    const requestId = draft.json().data.request.id as string;

    // Submitting needs a verified email first.
    const submit = () =>
      call("POST", `/doctors/me/verification-requests/${requestId}/submit`, {
        token,
      });
    const early = await submit();
    expect(early.statusCode).toBe(403);
    expect(early.json().errorCode).toBe("EMAIL_NOT_VERIFIED");
    await confirmEmail(email);
    const submitted = await submit();
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json().data.request.status).toBe("SUBMITTED");

    // The admin sees it in the queue, reads a document, and approves.
    const admin = await data.createAdmin();
    const adminCall = (method: "GET" | "POST", url: string, payload?: object) =>
      app.inject({
        method,
        url: `/api/v1${url}`,
        headers: authHeader(admin),
        payload,
      });
    const queue = await adminCall(
      "GET",
      `/admin/verification-requests?doctorId=${doctorId}`,
    );
    expect(queue.json().data).toEqual([
      expect.objectContaining({ id: requestId, status: "SUBMITTED" }),
    ]);
    const link = await adminCall("GET", `/files/${licenseFileId}/download`);
    expect(link.statusCode).toBe(200);
    const approved = await adminCall(
      "POST",
      `/admin/verification-requests/${requestId}/approve`,
      { note: "Registration checked with the council register" },
    );
    expect(approved.statusCode).toBe(200);

    // The badge, the public profile, search, and the email.
    const mine = await call("GET", "/doctors/me/profile", { token });
    expect(mine.json().data.doctor.isVerified).toBe(true);
    expect((await call("GET", `/doctors/${doctorId}`)).statusCode).toBe(200);
    const found = await call("GET", `/search/doctors?specialty=${specialty}`);
    expect(found.json().data.map((d: { id: string }) => d.id)).toEqual([
      doctorId,
    ]);
    expect(recordedEmails(email).map((e) => e.template)).toContain(
      "doctor-verification-approved",
    );
  });

  it("J5 MFA lifecycle: enable → logout → ticket rejected as Bearer → TOTP login → recovery login → code reuse rejected → refresh rotation → reuse detection", async () => {
    const email = `j5.${uniqueTag()}@test.divish.local`;
    const password = "J5-Journey-Pass1";

    // Register and enable MFA.
    const reg = await call("POST", "/auth/register", {
      payload: { email, password, firstName: "Jay", lastName: "Five" },
    });
    expect(reg.statusCode).toBe(201);
    data.trackUser(reg.json().data.user.id);
    const first = reg.json().data.tokens;

    const setup = await call("POST", "/auth/mfa/setup", {
      token: first.accessToken,
    });
    expect(setup.statusCode).toBe(200);
    const secret = setup.json().data.secret as string;
    const verify = await call("POST", "/auth/mfa/verify", {
      token: first.accessToken,
      payload: { token: totpFor(secret) },
    });
    expect(verify.statusCode).toBe(200);
    const recoveryCodes = verify.json().data.recoveryCodes as string[];

    // Log out of every session.
    expect(
      (await call("POST", "/auth/logout-all", { token: first.accessToken }))
        .statusCode,
    ).toBe(204);
    expect(
      (await call("GET", "/auth/me", { token: first.accessToken })).statusCode,
    ).toBe(401);

    // Password step gives only a ticket, which is not an access token.
    const pw = await call("POST", "/auth/login", {
      payload: { email, password },
    });
    expect(pw.json().data.mfaRequired).toBe(true);
    const ticket = pw.json().data.mfaTicket as string;
    expect((await call("GET", "/auth/me", { token: ticket })).statusCode).toBe(
      401,
    );

    // TOTP login.
    const totpLogin = await call("POST", "/auth/mfa/login", {
      payload: { mfaTicket: ticket, totpToken: totpFor(secret) },
    });
    expect(totpLogin.statusCode).toBe(200);
    expect(
      (
        await call("GET", "/auth/me", {
          token: totpLogin.json().data.tokens.accessToken,
        })
      ).statusCode,
    ).toBe(200);

    // Recovery-code login, then the same code is rejected.
    const ticket2 = (
      await call("POST", "/auth/login", { payload: { email, password } })
    ).json().data.mfaTicket;
    const recovery = await call("POST", "/auth/mfa/recovery-login", {
      payload: { mfaTicket: ticket2, recoveryCode: recoveryCodes[0] },
    });
    expect(recovery.statusCode).toBe(200);
    const ticket3 = (
      await call("POST", "/auth/login", { payload: { email, password } })
    ).json().data.mfaTicket;
    const reused = await call("POST", "/auth/mfa/recovery-login", {
      payload: { mfaTicket: ticket3, recoveryCode: recoveryCodes[0] },
    });
    expect(reused.statusCode).toBe(401);

    // Refresh rotation, then reuse of the old token kills the family.
    const r0 = recovery.json().data.tokens.refreshToken as string;
    const rotated = await call("POST", "/auth/refresh-token", {
      payload: { refreshToken: r0 },
    });
    expect(rotated.statusCode).toBe(200);
    const r1 = rotated.json().data.tokens.refreshToken as string;
    expect(
      (
        await call("POST", "/auth/refresh-token", {
          payload: { refreshToken: r0 },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await call("POST", "/auth/refresh-token", {
          payload: { refreshToken: r1 },
        })
      ).statusCode,
    ).toBe(401);
  });

  it("J7 scheduling: weekly template → search card → book → pay → reschedule → find by reference → template change", async () => {
    const specialty = `J7Spec${uniqueTag()}`;
    const { user: doctorUser, doctor } = await data.createDoctor({
      specialties: [specialty],
    });
    const doctorToken = accessTokenFor(doctorUser);
    const patient = accessTokenFor(await data.createPatient());

    // The doctor works every Monday; two weeks of slots open at once.
    const made = await call("POST", "/availability/templates", {
      token: doctorToken,
      payload: {
        weekday: "MONDAY",
        startTime: "10:00",
        endTime: "12:00",
        timezone: "Asia/Kolkata",
        // Not today, so the test never runs inside the working hours.
        effectiveFrom: new Date(Date.now() + 2 * 86_400_000)
          .toISOString()
          .slice(0, 10),
      },
    });
    expect(made.statusCode).toBe(201);
    const templateId = made.json().data.template.id;

    // The search card shows the first of them; the patient books it and pays.
    const card = (
      await call("GET", `/search/doctors?specialty=${specialty}`)
    ).json().data[0];
    const slots = (
      await call("GET", `/availability?doctorId=${doctor.id}`)
    ).json().data;
    expect(slots).toHaveLength(made.json().data.slots.created);
    expect(card.nextAvailableSlot.id).toBe(slots[0].id);
    const booked = await call("POST", "/bookings", {
      token: patient,
      payload: { slotId: card.nextAvailableSlot.id },
    });
    expect(booked.statusCode).toBe(201);
    const { id, bookingReference } = booked.json().data.consultation;
    const move = (newSlotId: string) =>
      call("POST", `/bookings/${id}/reschedule`, {
        token: patient,
        payload: { newSlotId },
      });
    expect((await move(slots[1].id)).json().errors.reason).toBe(
      "NOT_SCHEDULED",
    );
    const intent = await call("POST", "/payments/initiate", {
      token: patient,
      payload: { consultationId: id },
    });
    await call(
      "POST",
      intent.json().data.sandboxCompleteUrl.replace("/api/v1", ""),
      { token: patient, payload: { outcome: "success" } },
    );

    // Moved to the second slot, still paid; the first is on the card again.
    expect((await move(slots[1].id)).statusCode).toBe(200);
    const again = (
      await call("GET", `/search/doctors?specialty=${specialty}`)
    ).json().data[0];
    expect(again.nextAvailableSlot.id).toBe(slots[0].id);
    const found = await call(
      "GET",
      `/bookings/by-reference/${bookingReference}`,
      { token: doctorToken },
    );
    expect(found.json().data.consultation).toMatchObject({
      id,
      status: "SCHEDULED",
      slotId: slots[1].id,
      rescheduleCount: 1,
      payment: { status: "SUCCESS" },
    });

    // The doctor moves to the afternoon: the booking stays where it is.
    const changed = await call(
      "PATCH",
      `/availability/templates/${templateId}`,
      {
        token: doctorToken,
        payload: { startTime: "14:00", endTime: "16:00" },
      },
    );
    expect(changed.json().data.slots.withdrawn).toBe(slots.length - 1);
    const after = await call("GET", `/bookings/${id}`, { token: patient });
    expect(after.json().data.consultation).toMatchObject({
      status: "SCHEDULED",
      slotId: slots[1].id,
    });
  });

  it("J6 attacker suite: self-register ADMIN, ticket as Bearer, cross-patient reads, webhook replay, cross-user idempotency key", async () => {
    // 1. Registering as an admin is refused.
    const asAdmin = await call("POST", "/auth/register", {
      payload: {
        email: `j6.admin.${uniqueTag()}@test.divish.local`,
        password: "J6-Journey-Pass1",
        firstName: "Mal",
        lastName: "Lory",
        role: "ADMIN",
      },
    });
    expect(asAdmin.statusCode).toBe(400);

    // 2. An MFA ticket is not an access token.
    const { user: mfaUser } = await data.createMfaUser();
    const pw = await call("POST", "/auth/login", {
      payload: { email: mfaUser.email, password: TEST_PASSWORD },
    });
    const ticket = pw.json().data.mfaTicket as string;
    expect(ticket).toBeTruthy();
    for (const url of ["/auth/me", "/bookings/my-bookings"]) {
      expect((await call("GET", url, { token: ticket })).statusCode).toBe(401);
    }

    // Victim and attacker, both real patients.
    const register = async (tag: string) => {
      const email = `j6.${tag}.${uniqueTag()}@test.divish.local`;
      const res = await call("POST", "/auth/register", {
        payload: {
          email,
          password: "J6-Journey-Pass1",
          firstName: "Jay",
          lastName: "Six",
        },
      });
      data.trackUser(res.json().data.user.id);
      await confirmEmail(email);
      return res.json().data.tokens.accessToken as string;
    };
    const victim = await register("victim");
    const attacker = await register("attacker");
    const { doctor } = await data.createDoctor();
    const slot = await data.createSlot({ doctorId: doctor.id });

    // 5. The victim books with an Idempotency-Key; the attacker reuses it.
    const key = `j6-${uniqueTag()}`;
    const bookWith = (token: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/bookings",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
        payload: { slotId: slot.id, consultationType: "VIDEO" },
      });
    const victimBooking = await bookWith(victim);
    expect(victimBooking.statusCode).toBe(201);
    const id = victimBooking.json().data.consultation.id;
    const stolen = await bookWith(attacker);
    expect(stolen.headers["x-idempotent-replay"]).toBeUndefined();
    expect(stolen.json().errorCode).toBe("SLOT_UNAVAILABLE");
    expect(stolen.body).not.toContain(id);

    // 3. Cross-patient reads and actions are refused.
    for (const url of [
      `/bookings/${id}`,
      `/consultations/${id}`,
      `/payments/consultation/${id}`,
    ]) {
      expect(
        (await call("GET", url, { token: attacker })).statusCode,
        url,
      ).toBe(403);
    }
    expect(
      (
        await call("POST", "/payments/initiate", {
          token: attacker,
          payload: { consultationId: id },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call("POST", `/bookings/${id}/cancel`, {
          token: attacker,
          payload: { cancellationReason: "Not mine to cancel" },
        })
      ).statusCode,
    ).toBe(403);

    // 4. A captured webhook cannot be replayed: not as is, and not later.
    const amount = Number(
      victimBooking.json().data.consultation.doctor.consultationFee,
    );
    const captured = signedWebhook({
      event: "payment.succeeded",
      data: {
        consultationId: id,
        transactionId: `txn_${uniqueTag()}`,
        amount,
        currency: "INR",
      },
    });
    const deliver = (headers: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: "/api/v1/payments/webhook",
        headers,
        payload: captured.payload,
      });
    expect((await deliver(captured.headers)).json().status).toBe(
      "PAYMENT_SUCCESS",
    );
    expect((await deliver(captured.headers)).json().status).toBe(
      "IDEMPOTENT_IGNORE",
    );
    const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
    const stale = await deliver({
      ...captured.headers,
      "x-divish-signature": webhookSignature(captured.payload, {
        timestamp: tenMinutesAgo,
      }),
    });
    expect(stale.statusCode).toBe(401);
    // Nothing the attacker did changed the victim's booking.
    const mine = await call("GET", `/bookings/${id}`, { token: victim });
    expect(mine.json().data.consultation).toMatchObject({
      status: "SCHEDULED",
      patientId: expect.any(String),
    });
  });

  it("J8 the visit: book → pay → intake → report → both join the call → chat → complete → history", async () => {
    const { user: doctorUser, doctor } = await data.createDoctor();
    const patientUser = await data.createPatient();
    uploaders.add(patientUser.id);
    const patient = accessTokenFor(patientUser);
    const doc = accessTokenFor(doctorUser);
    const slot = await data.createSlot({
      doctorId: doctor.id,
      startsInMinutes: 5,
    });
    const booked = await call("POST", "/bookings", {
      token: patient,
      payload: { slotId: slot.id, consultationType: "VIDEO" },
    });
    const { id, meetingLink } = booked.json().data.consultation;
    expect(meetingLink).toMatch(new RegExp(`/consultations/${id}$`));
    const visit = `/consultations/${id}`;

    // Nothing is open until it is paid for.
    const early = await call("POST", `${visit}/room-token`, { token: patient });
    expect(early.json().errors.reason).toBe("NOT_CONFIRMED");
    const intent = await call("POST", "/payments/initiate", {
      token: patient,
      payload: { consultationId: id },
    });
    await call(
      "POST",
      intent.json().data.sandboxCompleteUrl.replace("/api/v1", ""),
      { token: patient, payload: { outcome: "success" } },
    );

    // The patient prepares; the doctor reads it.
    const intake = await call("POST", `${visit}/intake`, {
      token: patient,
      payload: {
        symptoms: "Trouble sleeping",
        duration: "2 weeks",
        currentMedicines: [],
        allergies: ["Peanuts"],
      },
    });
    expect(intake.statusCode).toBe(201);
    const fileId = await uploadPdf(app, `Bearer ${patient}`, {
      purpose: "consultation-attachment",
    });
    const shared = await call("POST", `${visit}/attachments`, {
      token: patient,
      payload: { fileId },
    });
    const attachmentId = shared.json().data.attachment.id;
    const form = await call("GET", `${visit}/intake`, { token: doc });
    expect(form.json().data.intake.allergies).toEqual(["Peanuts"]);
    const link = await call(
      "GET",
      `${visit}/attachments/${attachmentId}/download`,
      { token: doc },
    );
    expect((await fetch(link.json().data.download.url)).status).toBe(200);

    // Both get into the call: the consultation starts by itself.
    for (const [token, user] of [
      [patient, patientUser],
      [doc, doctorUser],
    ] as const) {
      const access = await call("POST", `${visit}/room-token`, { token });
      expect(await validateRoomToken(access.json().data.room.token)).toBe(200);
      await sendCallEvent(app, {
        event: "participant_joined",
        room: id,
        identity: user.id,
        sid: `PA_${user.id.slice(0, 8)}`,
      });
    }
    const during = await call("GET", visit, { token: patient });
    expect(during.json().data.consultation).toMatchObject({
      status: "IN_PROGRESS",
      hasIntake: true,
    });

    // A word in the chat, then it is over: no more messages, history stays.
    const say = (token: string, body: string) =>
      call("POST", `${visit}/messages`, {
        token,
        payload: { clientMessageId: `j8-${uniqueTag()}`, body },
      });
    expect((await say(doc, "Try warm milk at night")).statusCode).toBe(201);
    const done = await call("PATCH", `${visit}/status`, {
      token: doc,
      payload: { status: "COMPLETED" },
    });
    expect(done.statusCode).toBe(200);
    expect((await say(patient, "Thank you")).statusCode).toBe(409);
    const messages = await call("GET", `${visit}/messages`, { token: patient });
    expect(
      messages.json().data.messages.map((m: { body: string }) => m.body),
    ).toEqual(["Try warm milk at night"]);
    const history = await call(
      "GET",
      `/doctors/me/patients/${patientUser.id}/history`,
      { token: doc },
    );
    expect(history.json().data).toMatchObject([{ id, status: "COMPLETED" }]);
    await livekit().deleteRoom(id);
  });

  it("J9 paper and money: pay → invoice → prescription → amended → checked → earned → part refunded → paid out", async () => {
    const { user: doctorUser, doctor } = await data.createDoctor({ fee: 600 });
    const patientUser = await data.createPatient();
    const patient = accessTokenFor(patientUser);
    const doc = accessTokenFor(doctorUser);
    const admin = accessTokenFor(await data.createAdmin(), {
      mfaVerified: true,
    });
    const slot = await data.createSlot({ doctorId: doctor.id });
    const booked = await call("POST", "/bookings", {
      token: patient,
      payload: { slotId: slot.id, consultationType: "VIDEO" },
    });
    const { id } = booked.json().data.consultation;
    const intent = await call("POST", "/payments/initiate", {
      token: patient,
      payload: { consultationId: id },
    });
    const { paymentId, sandboxCompleteUrl } = intent.json().data;
    const sandbox = (outcome: string) =>
      call("POST", sandboxCompleteUrl.replace("/api/v1", ""), {
        token: patient,
        payload: { outcome },
      });
    expect((await sandbox("success")).json().status).toBe("PAYMENT_SUCCESS");

    // The worker's part, then the receipt is there.
    await invoicesService.issue(paymentId);
    const receipt = await call("GET", `/payments/consultation/${id}/invoice`, {
      token: patient,
    });
    const pdf = await fetch(receipt.json().data.invoice.download.url);
    expect(pdf.status).toBe(200);
    await pdf.arrayBuffer();

    // The visit: the doctor looks a medicine up and prescribes it.
    await bringVisitForward(id);
    for (const status of ["IN_PROGRESS", "COMPLETED"]) {
      const res = await call("PATCH", `/consultations/${id}/status`, {
        token: doc,
        payload: { status },
      });
      expect(res.statusCode).toBe(200);
    }
    const found = await call("GET", "/medicines?q=triphla", { token: doc });
    const medicine = found.json().data.medicines[0].name;
    expect(medicine).toMatch(/^Triphala/);
    const content = {
      diagnosis: "Slow digestion",
      medications: [
        { name: medicine, dosage: "5 g", frequency: "Night", durationDays: 7 },
      ],
    };
    const issued = await call("POST", "/prescriptions", {
      token: doc,
      payload: { consultationId: id, ...content },
    });
    const amended = await call(
      "POST",
      `/prescriptions/${issued.json().data.prescription.id}/amendments`,
      { token: doc, payload: { ...content, reason: "Dose made clearer" } },
    );
    expect(amended.statusCode).toBe(201);
    const mine = await call("GET", "/prescriptions/my", { token: patient });
    expect(mine.json().data).toMatchObject([{ version: 2 }]);

    // The pharmacist scans the printed page.
    const paper = await call(
      "GET",
      `/prescriptions/${mine.json().data[0].id}/pdf`,
      { token: patient },
    );
    const code = new URL((await readQr(paper.rawPayload))!);
    const check = await app.inject({ method: "GET", url: code.pathname });
    expect(check.json().data.verification).toMatchObject({
      valid: true,
      inForce: true,
    });

    // The doctor earned 80%; a part refund takes its share back.
    const key = `j9-${uniqueTag()}`;
    data.trackIdempotencyKey(key);
    const refund = await call("POST", `/admin/payments/${paymentId}/refund`, {
      token: admin,
      payload: { amount: 100, reason: "Call started late" },
      headers: { "idempotency-key": key },
    });
    expect(refund.statusCode).toBe(202);
    await refundsService.submit(refund.json().data.refund.id);
    expect((await sandbox("refund")).json().status).toBe("REFUND_PROCESSED");
    const earnings = () =>
      call("GET", "/doctors/me/earnings/summary", { token: doc }).then(
        (r) => r.json().data.earnings,
      );
    expect(await earnings()).toMatchObject({ pending: "400.00" });
    const payout = await call("POST", "/admin/payouts", {
      token: admin,
      payload: {
        doctorId: doctor.id,
        amount: 400,
        reference: `NEFT-${uniqueTag()}`,
      },
    });
    expect(payout.statusCode).toBe(201);
    expect(await earnings()).toMatchObject({
      pending: "0.00",
      settled: "400.00",
    });
  });

  it("J10 after the visit: book → pay → notified and reminded → visit → review → rating → moderated → in the admin figures and audit export", async () => {
    const { user: doctorUser, doctor } = await data.createDoctor({
      fee: 700,
      firstName: "Meera",
      lastName: "Rao",
    });
    const patientUser = await data.createUser({
      role: "PATIENT",
      firstName: "Kiran",
      lastName: "Das",
    });
    const patient = accessTokenFor(patientUser);
    const doc = accessTokenFor(doctorUser);
    const adminUser = await data.createAdmin();
    const admin = accessTokenFor(adminUser, { mfaVerified: true });
    const slot = await data.createSlot({
      doctorId: doctor.id,
      startsInMinutes: 30 * 60,
    });
    const booked = await call("POST", "/bookings", {
      token: patient,
      payload: { slotId: slot.id, consultationType: "VIDEO" },
    });
    const { id } = booked.json().data.consultation;
    const intent = await call("POST", "/payments/initiate", {
      token: patient,
      payload: { consultationId: id },
    });
    const { paymentId, sandboxCompleteUrl } = intent.json().data;
    const paid = await call("POST", sandboxCompleteUrl.replace("/api/v1", ""), {
      token: patient,
      payload: { outcome: "success" },
    });
    expect(paid.json().status).toBe("PAYMENT_SUCCESS");

    // The worker delivers what the payment queued: two reminders are
    // planned, and the confirmation and receipt arrive in both inboxes.
    const queued = (peekJobQueue() as RecordingJobQueue).jobs.filter(
      (j) =>
        j.name === "notifications.dispatch" &&
        [id, paymentId].some((x) => JSON.stringify(j.payload).includes(x)),
    );
    expect(
      queued.filter((j) => j.id.startsWith("notify.reminder.")),
    ).toHaveLength(2);
    for (const j of queued) {
      await notificationsService.dispatch(j.payload as NotificationEvent);
    }
    const inbox = (token: string) =>
      call("GET", "/notifications", { token }).then((r) => r.json());
    const patientInbox = await inbox(patient);
    expect(patientInbox.data.map((n: { type: string }) => n.type)).toEqual(
      expect.arrayContaining([
        "BOOKING_CONFIRMED",
        "PAYMENT_RECEIPT",
        "CONSULTATION_REMINDER",
      ]),
    );
    expect(
      (await inbox(doc)).data.map((n: { type: string }) => n.type),
    ).toEqual(
      expect.arrayContaining(["BOOKING_RECEIVED", "CONSULTATION_REMINDER"]),
    );
    expect(recordedEmails(patientUser.email).map((e) => e.template)).toEqual(
      expect.arrayContaining([
        "booking-confirmed",
        "payment-receipt",
        "consultation-reminder",
      ]),
    );
    const read = await call("POST", "/notifications/read-all", {
      token: patient,
    });
    expect(read.json().data.marked).toBe(patientInbox.meta.total);
    const unread = await call("GET", "/notifications/unread-count", {
      token: patient,
    });
    expect(unread.json().data.unread).toBe(0);

    // Not yet: a review needs a completed visit.
    const early = await call("POST", `/consultations/${id}/review`, {
      token: patient,
      payload: { rating: 5 },
    });
    expect(early.json().errorCode).toBe("REVIEW_NOT_ALLOWED");
    await bringVisitForward(id);
    for (const status of ["IN_PROGRESS", "COMPLETED"]) {
      const res = await call("PATCH", `/consultations/${id}/status`, {
        token: doc,
        payload: { status },
      });
      expect(res.statusCode).toBe(200);
    }
    const review = await call("POST", `/consultations/${id}/review`, {
      token: patient,
      payload: { rating: 4, comment: "Helpful and on time" },
    });
    expect(review.statusCode).toBe(201);
    const reviewId = review.json().data.review.id;
    const changed = await call("PATCH", `/reviews/${reviewId}`, {
      token: patient,
      payload: { rating: 5 },
    });
    expect(changed.json().data.review.rating).toBe(5);

    const profile = () =>
      call("GET", `/doctors/${doctor.id}`).then((r) => r.json().data.doctor);
    expect(await profile()).toMatchObject({ rating: "5.00", totalReviews: 1 });
    const listed = await call("GET", `/doctors/${doctor.id}/reviews`);
    expect(listed.json().data).toEqual([
      expect.objectContaining({
        authorName: "Kiran D.",
        rating: 5,
        edited: true,
      }),
    ]);

    // A moderator hides it: the rating goes with it.
    const hidden = await call("POST", `/admin/reviews/${reviewId}/hide`, {
      token: admin,
      payload: { reason: "Names another patient" },
    });
    expect(hidden.statusCode).toBe(200);
    expect(await profile()).toMatchObject({ rating: null, totalReviews: 0 });

    // The day shows up in the admin figures and in the earnings of the doctor.
    const today = new Date().toISOString().slice(0, 10);
    const figures = await call(
      "GET",
      `/admin/analytics/timeseries?from=${today}&to=${today}&timeZone=UTC`,
      { token: admin },
    );
    const bucket = figures.json().data.series.buckets[0];
    expect(bucket.start).toBe(today);
    expect(bucket.bookings).toBeGreaterThanOrEqual(1);
    expect(Number(bucket.gross)).toBeGreaterThanOrEqual(700);
    const earned = await call(
      "GET",
      `/doctors/me/earnings/timeseries?from=${today}&to=${today}&timeZone=UTC`,
      { token: doc },
    );
    expect(earned.json().data.series.totals).toMatchObject({
      consultations: 1,
      earned: "560.00",
    });

    // And the moderation is in the audit export.
    const from = new Date(Date.now() - 3600_000).toISOString();
    const to = new Date(Date.now() + 60_000).toISOString();
    const csv = await call(
      "GET",
      `/admin/audit-logs/export?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&action=REVIEW_HIDDEN&actorId=${adminUser.id}`,
      { token: admin },
    );
    expect(csv.statusCode).toBe(200);
    const lines = csv.body.trim().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(reviewId);
  });
});
