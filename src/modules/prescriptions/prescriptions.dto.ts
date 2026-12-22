import { z } from "zod";
import { dateTime } from "../../shared/http/response-schemas.js";
import { medicationItemSchema } from "./prescriptions.schemas.js";

/**
 * A prescription as its patient, its doctor and administrators see it:
 * decrypted, with the outcome of the signature check instead of the raw
 * signature (QA-37).
 */
export const prescriptionSchema = z.object({
  id: z.string(),
  consultationId: z.string(),
  doctorId: z.string(),
  /** The doctor's name when it was issued. */
  doctorName: z.string(),
  patientId: z.string(),
  diagnosis: z.string(),
  medications: z.array(medicationItemSchema),
  advice: z.string().nullable(),
  version: z.number().int(),
  /** The version this one replaced, and why; null for the first. */
  supersedesId: z.string().nullable(),
  amendmentReason: z.string().nullable(),
  signatureVersion: z.number().int(),
  signatureValid: z.boolean(),
  createdAt: dateTime,
});

/** One in a list. `prescription` is null when it failed its integrity check. */
export const prescriptionEntrySchema = z.object({
  id: z.string(),
  consultationId: z.string(),
  version: z.number().int(),
  doctorName: z.string(),
  createdAt: dateTime,
  prescription: prescriptionSchema.nullable(),
});

/** Public: nothing about the patient or what was prescribed. */
export const prescriptionVerificationSchema = z.object({
  valid: z.boolean(),
  doctorName: z.string().optional(),
  issuedAt: dateTime.optional(),
  version: z.number().int().optional(),
  /** False when the doctor has issued a newer version. */
  inForce: z.boolean().optional(),
});

export type PrescriptionDto = z.output<typeof prescriptionSchema>;
export type PrescriptionEntryDto = z.output<typeof prescriptionEntrySchema>;
export type PrescriptionVerificationDto = z.output<
  typeof prescriptionVerificationSchema
>;
