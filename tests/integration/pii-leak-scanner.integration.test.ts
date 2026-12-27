/**
 * Phase 5 exit gate: the PII/PHI leak scanner.
 *
 * Calls every GET route of the API as every kind of caller and checks each
 * successful reply against what that caller may see:
 *  - no ciphertext (`iv:authTag:ciphertext`) ever leaves the server;
 *  - secrets (password hashes, MFA secrets, raw signatures) never appear;
 *  - personal data (email, phone, address, date of birth, emergency contact,
 *    blood group) appears only on the caller's own account, and the account
 *    email additionally to an administrator;
 *  - prescription content appears only on the prescription route, and notes
 *    only on consultation views, to that consultation's parties and admins.
 * The check is by key *and* by value, so a renamed field cannot slip past.
 * A GET route without an entry below fails the test: new routes must be
 * added here before they ship.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  LedgerEntryType,
  PaymentStatus,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { encryptData } from "../../src/shared/security/crypto.js";
import { getObjectStorage } from "../../src/infrastructure/storage/object-storage.js";
import { invoicesService } from "../../src/modules/payments/invoices.service.js";
import { notificationsService } from "../../src/modules/notifications/notifications.service.js";
import { signatureDigest } from "../../src/modules/prescriptions/prescription-signature.js";
import {
  authHeader,
  buildTestApp,
  CIPHERTEXT_PATTERN,
  collectKeys,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

type Role = "anonymous" | "patient" | "otherPatient" | "doctor" | "admin";
const ROLES: Role[] = [
  "anonymous",
  "patient",
  "otherPatient",
  "doctor",
  "admin",
];

const SECRET_KEYS = [
  "passwordHash",
  "mfaSecret",
  "mfaPendingSecret",
  "mfaRecoveryCodes",
  "digitalSignature",
  "tokenVersion",
  "tokenHash",
  "passwordHistory",
];
const PERSONAL_KEYS = [
  "email",
  "phone",
  "address",
  "dateOfBirth",
  "emergencyContactName",
  "emergencyContactPhone",
  "bloodGroup",
  "gender",
];

describe("PII/PHI leak scanner (Phase 5 exit)", () => {
  let app: FastifyInstance;
  const data = new TestData();
  const tag = uniqueTag();

  const users = {} as Record<Exclude<Role, "anonymous">, User>;
  let doctorId: string;
  let unverifiedDoctorId: string;
  let consultationId: string;
  let bookingReference: string;
  let fileId: string;
  let attachmentId: string;
  let specialty: string;
  let ownRequestId: string;
  let queuedRequestId: string;
  let prescriptionId: string;
  let digest: string;

  const PHI = {
    diagnosis: `Diagnosis-${tag}`,
    advice: `Advice-${tag}`,
    notes: `BookingNote-${tag}`,
    clinicalNotes: `ClinicalNote-${tag}`,
    message: `ChatMessage-${tag}`,
    intake: `IntakeAnswer-${tag}`,
  };
  const personal = {
    phone: `+91-90${tag.slice(0, 8).replace(/\D/g, "7").padEnd(8, "7")}`,
    address: `42 Leak Lane ${tag}`,
    emergencyContactName: `EC-${tag}`,
    emergencyContactPhone: `+9198${tag.replace(/\D/g, "5").padEnd(8, "5").slice(0, 8)}`,
  };

  beforeAll(async () => {
    await getObjectStorage().ensureBucket();
    app = await buildTestApp();
    specialty = `Scan${tag}`;

    users.patient = await data.createPatient({
      email: `scan.patient.${tag}@test.divish.local`,
    });
    await prisma.profile.update({
      where: { userId: users.patient.id },
      data: {
        phone: personal.phone,
        address: personal.address,
        emergencyContactName: personal.emergencyContactName,
        emergencyContactPhone: personal.emergencyContactPhone,
        bloodGroup: "O_POSITIVE",
        gender: "FEMALE",
        dateOfBirth: new Date("1990-01-01"),
      },
    });
    users.otherPatient = await data.createPatient();
    const verified = await data.createDoctor({ specialties: [specialty] });
    users.doctor = verified.user;
    doctorId = verified.doctor.id;
    const unverified = await data.createDoctor({ verified: false });
    unverifiedDoctorId = unverified.doctor.id;
    // Phase 9: a reviewed request of the scan's doctor, and one in the queue.
    ownRequestId = (
      await prisma.doctorVerificationRequest.create({
        data: {
          doctorId,
          status: "REJECTED",
          registrationCouncil: "Scan Council",
          registrationYear: 2012,
          licenseNumber: verified.doctor.licenseNumber,
          submittedAt: new Date(),
          reviewedAt: new Date(),
          rejectionReason: "Scan: unreadable licence",
        },
      })
    ).id;
    queuedRequestId = (await data.createSubmittedRequest(unverified.doctor)).id;
    users.admin = await data.createAdmin();

    const slot = await data.createSlot({ doctorId });
    await data.createSlot({ doctorId }); // an open slot for the public list
    const { consultation, payment } = await data.createBooking({
      patientId: users.patient.id,
      doctor: verified.doctor,
      slot,
      status: ConsultationStatus.IN_PROGRESS,
      paymentStatus: PaymentStatus.SUCCESS,
      transactionId: `scan_txn_${tag}`,
      notes: PHI.notes,
      clinicalNotes: PHI.clinicalNotes,
    });
    consultationId = consultation.id;
    bookingReference = consultation.bookingReference;
    // Phase 12: an invoice, a dispute, an earning and a payout.
    await invoicesService.issue(payment.id);
    await prisma.dispute.create({
      data: { paymentId: payment.id, amount: 10, reason: "Scan dispute" },
    });
    await prisma.doctorLedgerEntry.create({
      data: {
        doctorId,
        consultationId,
        paymentId: payment.id,
        type: LedgerEntryType.EARNING,
        grossAmount: 500,
        feePercent: 20,
        platformFee: 100,
        netAmount: 400,
      },
    });
    await prisma.payout.create({
      data: {
        doctorId,
        amount: 1,
        entryCount: 0,
        reference: `scan-${tag}`,
        recordedById: users.admin.id,
      },
    });
    await prisma.scheduleTemplate.create({
      data: {
        doctorId,
        weekday: "MONDAY",
        startMinute: 540,
        endMinute: 600,
        slotDurationMinutes: 30,
        bufferMinutes: 0,
        timezone: "UTC",
        effectiveFrom: new Date("2026-01-01"),
      },
    });

    // A finished upload of the patient (Phase 8): metadata and download link.
    fileId = (
      await prisma.fileUpload.create({
        data: {
          ownerId: users.patient.id,
          purpose: "consultation-attachment",
          objectKey: `consultation-attachment/${tag}-scan`,
          filename: "lab-report.pdf",
          contentType: "application/pdf",
          maxBytes: 1024,
          sizeBytes: 512,
          status: "READY",
          expiresAt: new Date(Date.now() + 3600_000),
          completedAt: new Date(),
        },
      })
    ).id;

    // Phase 11: the consultation's file, chat and intake form.
    attachmentId = (
      await prisma.consultationAttachment.create({
        data: { consultationId, fileId, uploadedById: users.patient.id },
      })
    ).id;
    await prisma.consultationMessage.create({
      data: {
        consultationId,
        seq: 1,
        senderId: users.patient.id,
        clientMessageId: `scan-${tag}`,
        body: encryptData(PHI.message),
      },
    });
    await prisma.consultationIntake.create({
      data: {
        consultationId,
        payload: encryptData(
          JSON.stringify({
            symptoms: PHI.intake,
            duration: "2 days",
            currentMedicines: [],
            allergies: [],
            notes: null,
          }),
        ),
        submittedAt: new Date(),
      },
    });

    const issued = await app.inject({
      method: "POST",
      url: "/api/v1/prescriptions/",
      headers: authHeader(users.doctor),
      payload: {
        consultationId,
        diagnosis: PHI.diagnosis,
        medications: [
          {
            name: "Ashwagandha",
            dosage: "1 tab",
            frequency: "Daily",
            durationDays: 7,
          },
        ],
        advice: PHI.advice,
      },
    });
    expect(issued.statusCode).toBe(201);
    prescriptionId = issued.json().data.prescription.id;
    const { digitalSignature } = await prisma.prescription.findUniqueOrThrow({
      where: { id: prescriptionId },
    });
    digest = signatureDigest(digitalSignature);

    // Phase 13: a review of the consultation and the notifications its
    // booking sends (in-app, with names and times in them).
    await prisma.review.create({
      data: {
        consultationId,
        doctorId,
        patientId: users.patient.id,
        rating: 4,
        comment: "Scan review",
      },
    });
    await notificationsService.dispatch({
      kind: "booking.confirmed",
      consultationId,
    });
    await notificationsService.updatePreferences(users.patient.id, {
      reminderSms: true,
    });
  });

  /** A calendar day relative to today (UTC), YYYY-MM-DD. */
  const day = (offset: number) =>
    new Date(Date.now() + offset * 24 * 3600_000).toISOString().slice(0, 10);

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  /** Concrete URL for each GET route pattern. */
  const urlFor: Record<string, () => string> = {
    "/api/v1/auth/me": () => "/api/v1/auth/me",
    "/api/v1/doctors/:id": () => `/api/v1/doctors/${doctorId}`,
    "/api/v1/doctors/me/profile": () => "/api/v1/doctors/me/profile",
    "/api/v1/availability": () => `/api/v1/availability?doctorId=${doctorId}`,
    "/api/v1/bookings/my-bookings": () => "/api/v1/bookings/my-bookings",
    "/api/v1/bookings/by-reference/:reference": () =>
      `/api/v1/bookings/by-reference/${bookingReference}`,
    "/api/v1/availability/templates": () => "/api/v1/availability/templates",
    "/api/v1/availability/mine": () => "/api/v1/availability/mine",
    "/api/v1/specialties": () => "/api/v1/specialties",
    "/api/v1/bookings/:id": () => `/api/v1/bookings/${consultationId}`,
    "/api/v1/consultations/:id": () =>
      `/api/v1/consultations/${consultationId}`,
    "/api/v1/consultations/:id/review": () =>
      `/api/v1/consultations/${consultationId}/review`,
    "/api/v1/consultations/:id/messages": () =>
      `/api/v1/consultations/${consultationId}/messages`,
    "/api/v1/consultations/:id/attachments": () =>
      `/api/v1/consultations/${consultationId}/attachments`,
    "/api/v1/consultations/:id/attachments/:attachmentId/download": () =>
      `/api/v1/consultations/${consultationId}/attachments/${attachmentId}/download`,
    "/api/v1/consultations/:id/intake": () =>
      `/api/v1/consultations/${consultationId}/intake`,
    "/api/v1/doctors/me/patients/:patientId/history": () =>
      `/api/v1/doctors/me/patients/${users.patient.id}/history`,
    "/api/v1/prescriptions/consultation/:consultationId": () =>
      `/api/v1/prescriptions/consultation/${consultationId}`,
    "/api/v1/payments/consultation/:consultationId": () =>
      `/api/v1/payments/consultation/${consultationId}`,
    "/api/v1/search/doctors": () =>
      `/api/v1/search/doctors?specialty=${specialty}`,
    "/api/v1/admin/analytics": () => "/api/v1/admin/analytics",
    "/api/v1/admin/audit-logs": () => "/api/v1/admin/audit-logs?limit=100",
    "/api/v1/admin/doctors/:id": () =>
      `/api/v1/admin/doctors/${unverifiedDoctorId}`,
    "/api/v1/admin/doctors": () => "/api/v1/admin/doctors?limit=100",
    "/api/v1/files/:id": () => `/api/v1/files/${fileId}`,
    "/api/v1/files/:id/download": () => `/api/v1/files/${fileId}/download`,
    "/api/v1/patients/me/profile": () => "/api/v1/patients/me/profile",
    "/api/v1/doctors/me/verification-requests": () =>
      "/api/v1/doctors/me/verification-requests",
    "/api/v1/doctors/me/verification-requests/:id": () =>
      `/api/v1/doctors/me/verification-requests/${ownRequestId}`,
    "/api/v1/admin/verification-requests": () =>
      "/api/v1/admin/verification-requests?limit=100",
    "/api/v1/admin/verification-requests/:id": () =>
      `/api/v1/admin/verification-requests/${queuedRequestId}`,
    "/api/v1/admin/users": () => `/api/v1/admin/users?q=scan.patient.${tag}`,
    "/api/v1/admin/users/:id": () => `/api/v1/admin/users/${users.patient.id}`,
    // Scoped to the scan's patient, so the booking with notes is in the page.
    "/api/v1/admin/bookings": () =>
      `/api/v1/admin/bookings?patientId=${users.patient.id}`,
    "/api/v1/prescriptions/my": () => "/api/v1/prescriptions/my",
    "/api/v1/prescriptions/:id/pdf": () =>
      `/api/v1/prescriptions/${prescriptionId}/pdf`,
    "/api/v1/prescriptions/verify/:id/:signatureDigest": () =>
      `/api/v1/prescriptions/verify/${prescriptionId}/${digest}`,
    "/api/v1/medicines": () => "/api/v1/medicines?q=ashwagandha",
    "/api/v1/payments/my": () => "/api/v1/payments/my",
    "/api/v1/payments/consultation/:consultationId/invoice": () =>
      `/api/v1/payments/consultation/${consultationId}/invoice`,
    "/api/v1/doctors/me/earnings": () => "/api/v1/doctors/me/earnings",
    "/api/v1/doctors/me/earnings/summary": () =>
      "/api/v1/doctors/me/earnings/summary",
    "/api/v1/doctors/me/payouts": () => "/api/v1/doctors/me/payouts",
    "/api/v1/admin/payments": () =>
      `/api/v1/admin/payments?patientId=${users.patient.id}`,
    "/api/v1/admin/disputes": () => "/api/v1/admin/disputes?limit=100",
    "/api/v1/admin/payouts": () => `/api/v1/admin/payouts?doctorId=${doctorId}`,
    "/api/v1/admin/payouts/balances": () =>
      "/api/v1/admin/payouts/balances?limit=100",
    // Phase 13
    "/api/v1/reviews/mine": () => "/api/v1/reviews/mine",
    "/api/v1/doctors/:id/reviews": () => `/api/v1/doctors/${doctorId}/reviews`,
    "/api/v1/admin/reviews": () => `/api/v1/admin/reviews?doctorId=${doctorId}`,
    "/api/v1/notifications": () => "/api/v1/notifications",
    "/api/v1/notifications/unread-count": () =>
      "/api/v1/notifications/unread-count",
    "/api/v1/notifications/preferences": () =>
      "/api/v1/notifications/preferences",
    "/api/v1/admin/analytics/timeseries": () =>
      `/api/v1/admin/analytics/timeseries?from=${day(-30)}&to=${day(0)}`,
    "/api/v1/doctors/me/earnings/timeseries": () =>
      `/api/v1/doctors/me/earnings/timeseries?from=${day(-30)}&to=${day(0)}&interval=week`,
    "/api/v1/admin/audit-logs/export": () =>
      `/api/v1/admin/audit-logs/export?from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 3600_000).toISOString())}`,
  };

  /** Routes whose replies may carry each kind of PHI (to permitted callers). */
  const PHI_ROUTES = {
    prescription: new Set([
      "/api/v1/prescriptions/consultation/:consultationId",
      "/api/v1/prescriptions/my",
    ]),
    notes: new Set([
      "/api/v1/bookings/my-bookings",
      "/api/v1/bookings/:id",
      "/api/v1/bookings/by-reference/:reference",
      "/api/v1/consultations/:id",
      "/api/v1/doctors/me/patients/:patientId/history",
    ]),
    message: new Set(["/api/v1/consultations/:id/messages"]),
    intake: new Set(["/api/v1/consultations/:id/intake"]),
  };

  /** The caller's own account: everything personal is theirs to see. */
  const OWN_ACCOUNT_ROUTES = new Set([
    "/api/v1/auth/me",
    "/api/v1/patients/me/profile",
  ]);
  /** Administrators may see account emails here, nothing more personal. */
  const ADMIN_EMAIL_ROUTES = new Set([
    "/api/v1/admin/audit-logs",
    "/api/v1/admin/audit-logs/export",
    "/api/v1/admin/doctors",
    "/api/v1/admin/doctors/:id",
    "/api/v1/admin/users",
    "/api/v1/admin/users/:id",
    "/api/v1/admin/verification-requests",
    "/api/v1/admin/verification-requests/:id",
  ]);

  function allowedPersonalKeys(route: string, role: Role): Set<string> {
    if (OWN_ACCOUNT_ROUTES.has(route)) return new Set(PERSONAL_KEYS);
    if (role === "admin" && ADMIN_EMAIL_ROUTES.has(route)) {
      return new Set(["email"]);
    }
    return new Set();
  }

  function apiGetRoutes(): string[] {
    return [
      ...new Set(
        app.routeTable
          .filter((r) => r.method === "GET" && r.url.startsWith("/api/v1"))
          .map((r) => r.url),
      ),
    ].sort();
  }

  it("knows every GET route of the API", () => {
    const unknown = apiGetRoutes().filter((r) => !(r in urlFor));
    expect(unknown, "add these routes to the leak scanner").toEqual([]);
  });

  it("no reply to any caller leaks ciphertext, secrets, personal data or misplaced PHI", async () => {
    const findings: string[] = [];
    let served = 0;

    for (const route of apiGetRoutes()) {
      for (const role of ROLES) {
        const res = await app.inject({
          method: "GET",
          url: urlFor[route]!(),
          headers: role === "anonymous" ? {} : authHeader(users[role]),
        });
        const where = `${role} GET ${route} (${res.statusCode})`;
        if (res.statusCode >= 500) findings.push(`${where}: server error`);
        // Refusals are covered elsewhere; even they must not leak, though.
        if (CIPHERTEXT_PATTERN.test(res.body))
          findings.push(`${where}: ciphertext`);
        if (res.statusCode !== 200) continue;
        served++;

        // A PDF or a CSV has no keys; who may open one is checked in its
        // own tests. Their bodies are still searched for values below.
        const isJson = String(res.headers["content-type"]).startsWith(
          "application/json",
        );
        const keys = isJson ? collectKeys(res.json()) : new Set<string>();
        for (const k of SECRET_KEYS) {
          if (keys.has(k)) findings.push(`${where}: secret key ${k}`);
        }
        const allowed = allowedPersonalKeys(route, role);
        for (const k of PERSONAL_KEYS) {
          if (keys.has(k) && !allowed.has(k)) {
            findings.push(`${where}: personal key ${k}`);
          }
        }

        // By value: the patient's contact data is theirs alone.
        const own = OWN_ACCOUNT_ROUTES.has(route) && role === "patient";
        for (const value of Object.values(personal)) {
          if (!own && res.body.includes(value)) {
            findings.push(`${where}: patient contact value`);
          }
        }
        const emailAllowed = own || (role === "admin" && allowed.has("email"));
        if (!emailAllowed && res.body.includes(users.patient.email)) {
          findings.push(`${where}: patient email value`);
        }

        // PHI only where it belongs.
        for (const v of [PHI.diagnosis, PHI.advice]) {
          if (res.body.includes(v) && !PHI_ROUTES.prescription.has(route)) {
            findings.push(`${where}: prescription content`);
          }
        }
        for (const v of [PHI.notes, PHI.clinicalNotes]) {
          if (res.body.includes(v) && !PHI_ROUTES.notes.has(route)) {
            findings.push(`${where}: consultation notes`);
          }
        }
        for (const kind of ["message", "intake"] as const) {
          if (!res.body.includes(PHI[kind])) continue;
          // For the two parties only, not even an administrator.
          const party = role === "patient" || role === "doctor";
          if (!PHI_ROUTES[kind].has(route) || !party) {
            findings.push(`${where}: ${kind}`);
          }
        }
      }
    }

    expect(findings).toEqual([]);
    // Sanity: the scan actually saw replies (not a run of 401s).
    expect(served).toBeGreaterThan(20);
  });

  it("the consultation's parties and an admin do see its PHI; others do not", async () => {
    const get = (url: string, user: User) =>
      app.inject({ method: "GET", url, headers: authHeader(user) });
    for (const role of ["patient", "doctor", "admin"] as const) {
      const p = await get(
        `/api/v1/prescriptions/consultation/${consultationId}`,
        users[role],
      );
      expect(p.body, role).toContain(PHI.diagnosis);
      const c = await get(
        `/api/v1/consultations/${consultationId}`,
        users[role],
      );
      expect(c.body, role).toContain(PHI.clinicalNotes);
    }
    const p = await get(
      `/api/v1/prescriptions/consultation/${consultationId}`,
      users.otherPatient,
    );
    expect(p.statusCode).toBe(403);
    expect(p.body).not.toContain(PHI.diagnosis);
  });
});
