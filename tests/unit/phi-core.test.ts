/**
 * Phase 5 pure units: deep redaction, prescription signature v2, the
 * clinical-notes window (D7), notes sealing, response schema helpers, the
 * DTO mappers and the distinct-secrets rule.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConsultationStatus, Prisma, type PrismaClient } from "@prisma/client";
import {
  consultationSchema,
  toConsultationDto,
} from "../../src/modules/consultations/consultations.dto.js";
import { encryptConsultationNotes } from "../../src/modules/consultations/notes-migration.js";
import {
  CIRCULAR,
  REDACTED,
  TRUNCATED,
  isSensitiveKey,
  redactSensitive,
} from "../../src/shared/security/redact.js";
import {
  PRESCRIPTION_SIGNATURE_VERSION,
  canonicalJson,
  signPrescription,
  signaturePayloadV2,
  verifyPrescriptionSignature,
  type PrescriptionSignatureFields,
} from "../../src/modules/prescriptions/prescription-signature.js";
import {
  CLINICAL_NOTES_EDIT_WINDOW_MS,
  canEditClinicalNotes,
} from "../../src/modules/consultations/state-machine.js";
import {
  isEncryptedValue,
  openNote,
  sealNote,
} from "../../src/modules/consultations/notes-crypto.js";
import {
  dateTime,
  decimalString,
  success,
} from "../../src/shared/http/response-schemas.js";
import {
  publicDoctorSchema,
  toAdminDoctor,
  toPublicDoctor,
  type DoctorWithUser,
} from "../../src/modules/doctors/doctors.dto.js";
import { refinedEnvironmentSchema } from "../../src/config/environment.js";
import { CIPHERTEXT_PATTERN } from "../helpers/app.js";

describe("redactSensitive (QA-47)", () => {
  it("redacts sensitive keys at any depth, in objects and arrays", () => {
    const out = redactSensitive({
      a: { password: "x", nested: { deeper: { refreshToken: "r" } } },
      list: [{ token: "abc" }, { ok: 1, notes: "PHI" }],
      keep: "visible",
    });
    expect(out).toEqual({
      a: { password: REDACTED, nested: { deeper: { refreshToken: REDACTED } } },
      list: [{ token: REDACTED }, { ok: 1, notes: REDACTED }],
      keep: "visible",
    });
  });

  it("matches keys case-insensitively and by fragment", () => {
    for (const k of [
      "PASSWORD",
      "currentPassword",
      "mfaPendingSecret",
      "webhookSecret",
      "accessToken",
      "tokens",
      "mfaTicket",
      "Authorization",
      "diagnosis",
      "medications",
      "advice",
      "clinicalNotes",
    ]) {
      expect(isSensitiveKey(k), k).toBe(true);
    }
    for (const k of ["email", "action", "ticketId", "consultationId", "code"]) {
      expect(isSensitiveKey(k), k).toBe(false);
    }
  });

  it("does not crash on a circular reference and marks it", () => {
    const node: Record<string, unknown> = { name: "root" };
    node.self = node;
    expect(redactSensitive(node)).toEqual({ name: "root", self: CIRCULAR });
  });

  it("treats a shared (non-circular) reference as data, not a cycle", () => {
    const shared = { id: 1 };
    expect(redactSensitive({ a: shared, b: shared })).toEqual({
      a: { id: 1 },
      b: { id: 1 },
    });
  });

  it("caps the depth instead of walking forever", () => {
    let deep: Record<string, unknown> = { password: "bottom" };
    for (let i = 0; i < 20; i++) deep = { child: deep };
    const json = JSON.stringify(redactSensitive(deep));
    expect(json).toContain(TRUNCATED);
    expect(json).not.toContain("bottom");
  });

  it("leaves non-plain objects (Date, Error, Decimal) and primitives untouched", () => {
    const date = new Date();
    const err = new Error("boom");
    const dec = new Prisma.Decimal("1.50");
    const out = redactSensitive({ date, err, dec, n: 1, s: "x", z: null });
    expect(out.date).toBe(date);
    expect(out.err).toBe(err);
    expect(out.dec).toBe(dec);
    expect(redactSensitive("plain")).toBe("plain");
    expect(redactSensitive(null)).toBeNull();
  });

  it("never mutates its input", () => {
    const input = { password: "x", inner: { token: "y" } };
    redactSensitive(input);
    expect(input).toEqual({ password: "x", inner: { token: "y" } });
  });
});

describe("prescription signature v2 (QA-37)", () => {
  const key = "unit_test_prescription_signing_key_32_chars_min";
  const fields: PrescriptionSignatureFields = {
    doctorId: "d1",
    licenseNumber: "LIC-1",
    consultationId: "c1",
    patientId: "p1",
    diagnosis: "Rhinitis",
    medications: [
      { name: "A", dosage: "1", frequency: "daily", durationDays: 5 },
    ],
    advice: "Rest",
    version: 1,
  };

  it("canonical JSON sorts keys at every level and drops undefined", () => {
    expect(
      canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: undefined } }),
    ).toBe('{"a":{"d":[2,{"x":2,"y":1}]},"b":1}');
    expect(canonicalJson([undefined, null, "s"])).toBe('[null,null,"s"]');
  });

  it("the signed payload does not depend on the order fields were built in", () => {
    const reordered = {
      ...fields,
      medications: [
        { durationDays: 5, frequency: "daily", dosage: "1", name: "A" },
      ],
    };
    expect(signaturePayloadV2(reordered)).toBe(signaturePayloadV2(fields));
    expect(signaturePayloadV2(fields)).toContain('"v":2');
  });

  it("verifies its own signature", () => {
    const stored = signPrescription(fields, key);
    expect(stored.signatureVersion).toBe(PRESCRIPTION_SIGNATURE_VERSION);
    expect(stored.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyPrescriptionSignature(fields, stored, key)).toBe(true);
  });

  it.each([
    ["advice", { advice: "Run" }],
    ["advice removed", { advice: null }],
    ["diagnosis", { diagnosis: "Other" }],
    ["patient", { patientId: "p2" }],
    ["licence", { licenseNumber: "LIC-2" }],
    ["version", { version: 2 }],
    [
      "medication dose",
      { medications: [{ ...fields.medications[0]!, dosage: "2" }] },
    ],
  ])("a changed %s fails verification", (_label, change) => {
    const stored = signPrescription(fields, key);
    expect(
      verifyPrescriptionSignature({ ...fields, ...change }, stored, key),
    ).toBe(false);
  });

  it("another key, a retired scheme or a malformed signature fails without throwing", () => {
    const stored = signPrescription(fields, key);
    expect(verifyPrescriptionSignature(fields, stored, `${key}_other`)).toBe(
      false,
    );
    expect(
      verifyPrescriptionSignature(
        fields,
        { ...stored, signatureVersion: 1 },
        key,
      ),
    ).toBe(false);
    expect(
      verifyPrescriptionSignature(fields, { ...stored, signature: "zz" }, key),
    ).toBe(false);
    expect(
      verifyPrescriptionSignature(
        fields,
        { ...stored, signature: stored.signature.toUpperCase() },
        key,
      ),
    ).toBe(false);
  });
});

describe("canEditClinicalNotes (decision D7)", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("allows IN_PROGRESS", () => {
    expect(
      canEditClinicalNotes(ConsultationStatus.IN_PROGRESS, null, now).ok,
    ).toBe(true);
  });

  it("allows COMPLETED up to exactly 24 hours, not after", () => {
    expect(
      canEditClinicalNotes(
        ConsultationStatus.COMPLETED,
        ago(CLINICAL_NOTES_EDIT_WINDOW_MS),
        now,
      ).ok,
    ).toBe(true);
    expect(
      canEditClinicalNotes(
        ConsultationStatus.COMPLETED,
        ago(CLINICAL_NOTES_EDIT_WINDOW_MS + 1),
        now,
      ).ok,
    ).toBe(false);
  });

  it("refuses COMPLETED without an end time", () => {
    expect(
      canEditClinicalNotes(ConsultationStatus.COMPLETED, null, now).ok,
    ).toBe(false);
  });

  it.each([
    ConsultationStatus.PENDING_PAYMENT,
    ConsultationStatus.SCHEDULED,
    ConsultationStatus.CANCELLED,
    ConsultationStatus.NO_SHOW,
  ])("refuses %s", (status) => {
    const r = canEditClinicalNotes(status, ago(1000), now);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(status);
  });
});

describe("notes sealing (QA-39)", () => {
  it("round-trips and stores ciphertext", () => {
    const sealed = sealNote("Headache for two weeks");
    expect(sealed).toMatch(CIPHERTEXT_PATTERN);
    expect(isEncryptedValue(sealed)).toBe(true);
    expect(openNote(sealed, { consultationId: "c", field: "notes" })).toBe(
      "Headache for two weeks",
    );
  });

  it("keeps absence as absence", () => {
    expect(sealNote(null)).toBeNull();
    expect(sealNote(undefined)).toBeUndefined();
    expect(openNote(null, { consultationId: "c", field: "notes" })).toBeNull();
  });

  it("withholds plaintext and tampered values instead of serving them", () => {
    expect(
      openNote("plain text", { consultationId: "c", field: "notes" }),
    ).toBeNull();
    const sealed = sealNote("secret");
    const last = sealed.slice(-1) === "0" ? "1" : "0";
    const tampered = sealed.slice(0, -1) + last;
    expect(
      openNote(tampered, { consultationId: "c", field: "clinicalNotes" }),
    ).toBeNull();
  });

  it("two seals of the same text differ (random IV)", () => {
    expect(sealNote("same")).not.toBe(sealNote("same"));
  });
});

describe("response schema helpers", () => {
  it("dateTime accepts a Date or an ISO string and emits a string", () => {
    const d = new Date("2026-01-01T00:00:00Z");
    // Replies are encoded (handler value -> JSON), as the serializer does.
    expect(z.encode(dateTime, d)).toBe("2026-01-01T00:00:00.000Z");
    expect(z.encode(dateTime, "2026-01-01T00:00:00.000Z")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(z.encode(dateTime.nullable(), null)).toBeNull();
    expect(() => z.encode(dateTime, 5 as never)).toThrow();
  });

  it("decimalString always has two decimals", () => {
    expect(z.encode(decimalString, new Prisma.Decimal("750"))).toBe("750.00");
    expect(z.encode(decimalString, new Prisma.Decimal("0.5"))).toBe("0.50");
    expect(z.encode(decimalString, 0)).toBe("0.00");
    expect(z.encode(decimalString, "12.50")).toBe("12.50");
    expect(() => z.encode(decimalString, {} as never)).toThrow();
  });

  it("success() strips undeclared keys when a reply is encoded", () => {
    const schema = success(publicDoctorSchema.pick({ id: true }));
    // The serializer encodes replies: stripping must hold in that direction.
    const out = z.encode(schema, {
      success: true,
      data: { id: "x", email: "leak@example.com" },
      extra: 1,
    } as never);
    expect(out).toEqual({ success: true, data: { id: "x" } });
  });
});

describe("doctor DTOs (QA-14)", () => {
  const doctor: DoctorWithUser & { user: { email: string } } = {
    id: "d1",
    userId: "u1",
    licenseNumber: "LIC",
    specialties: ["Ayurveda"],
    specialtiesNormalized: ["ayurveda"],
    experienceYears: 4,
    consultationFee: new Prisma.Decimal("750"),
    bio: null,
    isVerified: true,
    rating: new Prisma.Decimal("4.5"),
    totalReviews: 2,
    createdAt: new Date(),
    updatedAt: new Date(),
    user: {
      email: "doc@example.com",
      profile: { firstName: "A", lastName: "B" },
    },
  };

  it("the public view has exactly the public keys", () => {
    const parsed = z.encode(publicDoctorSchema, toPublicDoctor(doctor));
    expect(Object.keys(parsed).sort()).toEqual(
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
    expect(parsed.consultationFee).toBe("750.00");
    expect(parsed.rating).toBe("4.50");
  });

  it("a doctor without a loaded profile reads as null names", () => {
    const { user: _user, ...bare } = doctor;
    void _user;
    expect(toPublicDoctor(bare)).toMatchObject({
      firstName: null,
      lastName: null,
    });
  });

  it("the admin view adds the email and licence", () => {
    expect(toAdminDoctor(doctor)).toMatchObject({
      email: "doc@example.com",
      licenseNumber: "LIC",
    });
  });
});

describe("environment: distinct secrets", () => {
  const base = { ...process.env };

  it("accepts the test environment", () => {
    expect(refinedEnvironmentSchema.safeParse(base).success).toBe(true);
  });

  it("rejects a signing key equal to another secret", () => {
    const r = refinedEnvironmentSchema.safeParse({
      ...base,
      PRESCRIPTION_SIGNING_KEY: base.PAYMENT_WEBHOOK_SECRET,
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      // The later of the two in DISTINCT_SECRETS is the one reported.
      expect(r.error.issues[0]?.message).toBe(
        "PAYMENT_WEBHOOK_SECRET must differ from PRESCRIPTION_SIGNING_KEY",
      );
    }
  });

  it("rejects the MFA key reused as the data key", () => {
    const r = refinedEnvironmentSchema.safeParse({
      ...base,
      MFA_ENCRYPTION_KEY: base.DATA_ENCRYPTION_KEY,
    });
    expect(r.success).toBe(false);
  });

  it("requires a signing key of at least 32 characters", () => {
    const r = refinedEnvironmentSchema.safeParse({
      ...base,
      PRESCRIPTION_SIGNING_KEY: "short",
    });
    expect(r.success).toBe(false);
  });
});

describe("toConsultationDto", () => {
  const base = {
    id: "c1",
    bookingReference: "AMR-1",
    patientId: "p1",
    doctorId: "d1",
    slotId: "s1",
    activeSlotId: "s1",
    paymentDueAt: null,
    status: ConsultationStatus.SCHEDULED,
    consultationType: "VIDEO" as const,
    scheduledStartTime: new Date(),
    scheduledEndTime: new Date(),
    rescheduleCount: 0,
    actualStartTime: null,
    actualEndTime: null,
    meetingLink: null,
    cancellationReason: null,
    cancelledBy: null,
    notes: sealNote("Reason"),
    clinicalNotes: null,
    clinicalNotesUpdatedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  it("omits relations that were not loaded and never exposes internal columns", () => {
    const dto = toConsultationDto(base);
    for (const k of ["doctor", "patient", "slot", "payment", "activeSlotId"]) {
      expect(dto, k).not.toHaveProperty(k);
    }
    expect(dto).toMatchObject({ notes: "Reason", hasPrescription: false });
  });

  it("keeps a loaded-but-missing payment as null and hides notes on request", () => {
    const dto = toConsultationDto(
      { ...base, payment: null, prescriptions: [{ id: "rx" }] },
      { includeNotes: false },
    );
    expect(dto.payment).toBeNull();
    expect(dto.hasPrescription).toBe(true);
    expect(dto.notes).toBeNull();
    expect(z.encode(consultationSchema, dto)).toMatchObject({ payment: null });
  });

  it("a patient without a profile reads as null names", () => {
    const dto = toConsultationDto({
      ...base,
      patient: { id: "p1", profile: null },
    });
    expect(dto.patient).toEqual({ id: "p1", firstName: null, lastName: null });
  });
});

describe("encryptConsultationNotes (data migration)", () => {
  type Row = { id: string; notes: string | null; clinicalNotes: string | null };

  function fakeClient(rows: Row[], updateCount: (row: Row) => number) {
    const pages: Row[][] = [];
    return {
      pages,
      client: {
        consultation: {
          findMany: async (args: { take: number; cursor?: { id: string } }) => {
            const start = args.cursor
              ? rows.findIndex((r) => r.id === args.cursor!.id) + 1
              : 0;
            const page = rows.slice(start, start + args.take);
            pages.push(page);
            return page;
          },
          updateMany: async (args: { where: Row }) => ({
            count: updateCount(args.where),
          }),
        },
      } as unknown as PrismaClient,
    };
  }

  it("pages through every row, sealing plaintext and skipping ciphertext", async () => {
    const rows: Row[] = [
      { id: "a", notes: "plain", clinicalNotes: null },
      { id: "b", notes: sealNote("x"), clinicalNotes: null },
      { id: "c", notes: null, clinicalNotes: "plain clinical" },
    ];
    const { client, pages } = fakeClient(rows, () => 1);
    const result = await encryptConsultationNotes({ batchSize: 2, client });
    expect(result).toEqual({
      scanned: 3,
      encrypted: 2,
      skipped: 1,
      conflicts: 0,
    });
    expect(pages.map((p) => p.length)).toEqual([2, 1]);
  });

  it("counts a row changed concurrently as a conflict instead of overwriting it", async () => {
    const { client } = fakeClient(
      [{ id: "a", notes: "plain", clinicalNotes: null }],
      () => 0,
    );
    const result = await encryptConsultationNotes({ batchSize: 10, client });
    expect(result).toMatchObject({ encrypted: 0, conflicts: 1 });
  });

  it("stops cleanly on an exact multiple of the batch size", async () => {
    const { client, pages } = fakeClient(
      [
        { id: "a", notes: "1", clinicalNotes: null },
        { id: "b", notes: "2", clinicalNotes: null },
      ],
      () => 1,
    );
    await encryptConsultationNotes({ batchSize: 2, client });
    expect(pages.map((p) => p.length)).toEqual([2, 0]);
  });
});
