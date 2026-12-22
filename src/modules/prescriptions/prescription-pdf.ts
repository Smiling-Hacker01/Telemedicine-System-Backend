/**
 * The printed prescription (Phase 12): what a pharmacist needs, and a QR code
 * that opens the public check of this very version.
 */
import type { Gender } from "@prisma/client";
import { env } from "../../config/environment.js";
import type {
  PdfBlock,
  PdfDocumentSpec,
} from "../../infrastructure/pdf/pdf-renderer.js";
import type { PrescriptionDto } from "./prescriptions.dto.js";

export function verificationUrl(id: string, digest: string): string {
  return `${env.API_PUBLIC_URL}/api/v1/prescriptions/verify/${id}/${digest}`;
}

/** Whole years on the day of issue. Birth dates are calendar dates (UTC). */
export function ageOn(birth: Date, at: Date): number {
  const years = at.getUTCFullYear() - birth.getUTCFullYear();
  const beforeBirthday =
    at.getUTCMonth() < birth.getUTCMonth() ||
    (at.getUTCMonth() === birth.getUTCMonth() &&
      at.getUTCDate() < birth.getUTCDate());
  return beforeBirthday ? years - 1 : years;
}

const GENDER_LABEL: Partial<Record<Gender, string>> = {
  MALE: "Male",
  FEMALE: "Female",
  OTHER: "Other",
};

export function prescriptionDocument(p: {
  prescription: PrescriptionDto;
  doctorName: string;
  licenseNumber: string;
  bookingReference: string;
  patient: {
    firstName: string;
    lastName: string;
    dateOfBirth: Date | null;
    gender: Gender | null;
  } | null;
  superseded: boolean;
  digest: string;
}): PdfDocumentSpec {
  const { prescription: rx, patient } = p;
  const issuedAt = new Date(rx.createdAt);
  const issued = `${new Intl.DateTimeFormat("en-IN", {
    timeZone: env.DEFAULT_TIMEZONE,
    dateStyle: "long",
    timeStyle: "short",
  }).format(issuedAt)} (${env.DEFAULT_TIMEZONE})`;

  const patientRows: Array<[string, string]> = [
    [
      "Patient",
      `${patient?.firstName ?? ""} ${patient?.lastName ?? ""}`.trim() ||
        "Not given",
    ],
  ];
  if (patient?.dateOfBirth) {
    patientRows.push(["Age", `${ageOn(patient.dateOfBirth, issuedAt)} years`]);
  }
  const gender = patient?.gender && GENDER_LABEL[patient.gender];
  if (gender) patientRows.push(["Gender", gender]);

  const blocks: PdfBlock[] = [];
  if (p.superseded) {
    blocks.push({
      type: "heading",
      text: "REPLACED: a newer version exists. Do not dispense from this page.",
    });
  }
  blocks.push(
    {
      type: "keyValue",
      rows: [
        ["Doctor", p.doctorName],
        ["Registration number", p.licenseNumber],
        ["Issued", issued],
        ["Booking reference", p.bookingReference],
        ["Version", String(rx.version)],
        ...patientRows,
      ],
    },
    { type: "heading", text: "Diagnosis" },
    { type: "paragraph", text: rx.diagnosis },
    { type: "heading", text: "Medicines" },
    {
      type: "list",
      items: rx.medications.map((m) => {
        const days = `${m.durationDays} day${m.durationDays === 1 ? "" : "s"}`;
        const line = `${m.name}: ${m.dosage}, ${m.frequency}, for ${days}`;
        return m.instructions ? `${line}. ${m.instructions}` : line;
      }),
    },
  );
  if (rx.advice) {
    blocks.push(
      { type: "heading", text: "Advice" },
      { type: "paragraph", text: rx.advice },
    );
  }
  blocks.push(
    { type: "heading", text: "Check this prescription" },
    { type: "qr", data: verificationUrl(rx.id, p.digest) },
    {
      type: "paragraph",
      text: `Signed electronically by ${p.doctorName}. Scan the code to check that this page is genuine and still in force. Signature: ${p.digest}`,
    },
  );
  return { title: "Prescription", createdAt: issuedAt, blocks };
}
