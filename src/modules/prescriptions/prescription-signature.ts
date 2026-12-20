import crypto from "crypto";
import { env } from "../../config/environment.js";
import type { MedicationItem } from "./prescriptions.schemas.js";

/** The only scheme issued and verified (QA-37). */
export const PRESCRIPTION_SIGNATURE_VERSION = 2;

/** Everything the signature binds: who prescribed what, for whom, in which version. */
export interface PrescriptionSignatureFields {
  doctorId: string;
  licenseNumber: string;
  consultationId: string;
  patientId: string;
  diagnosis: string;
  medications: MedicationItem[];
  advice: string | null;
  version: number;
}

/**
 * Deterministic JSON: object keys sorted at every level, `undefined` members
 * dropped, array order kept. The same prescription always yields the same
 * bytes, whatever order its fields were built in.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v ?? null)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The exact bytes that are signed for scheme v2. */
export function signaturePayloadV2(f: PrescriptionSignatureFields): string {
  return canonicalJson({
    v: PRESCRIPTION_SIGNATURE_VERSION,
    doctorId: f.doctorId,
    licenseNumber: f.licenseNumber,
    consultationId: f.consultationId,
    patientId: f.patientId,
    diagnosis: f.diagnosis,
    medications: f.medications,
    advice: f.advice ?? null,
    version: f.version,
  });
}

/** HMAC-SHA256 (hex) of the v2 payload under PRESCRIPTION_SIGNING_KEY. */
export function signPrescription(
  fields: PrescriptionSignatureFields,
  key: string = env.PRESCRIPTION_SIGNING_KEY,
): { signature: string; signatureVersion: number } {
  const signature = crypto
    .createHmac("sha256", key)
    .update(signaturePayloadV2(fields))
    .digest("hex");
  return { signature, signatureVersion: PRESCRIPTION_SIGNATURE_VERSION };
}

/**
 * Constant-time check of a stored signature. Unknown or retired schemes and
 * malformed signatures are reported as invalid, never thrown.
 */
export function verifyPrescriptionSignature(
  fields: PrescriptionSignatureFields,
  stored: { signature: string; signatureVersion: number },
  key: string = env.PRESCRIPTION_SIGNING_KEY,
): boolean {
  if (stored.signatureVersion !== PRESCRIPTION_SIGNATURE_VERSION) return false;
  if (!/^[0-9a-f]{64}$/.test(stored.signature)) return false;
  const expected = Buffer.from(signPrescription(fields, key).signature, "hex");
  return crypto.timingSafeEqual(expected, Buffer.from(stored.signature, "hex"));
}
