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
  patientId: z.string(),
  diagnosis: z.string(),
  medications: z.array(medicationItemSchema),
  advice: z.string().nullable(),
  version: z.number().int(),
  signatureVersion: z.number().int(),
  signatureValid: z.boolean(),
  createdAt: dateTime,
});

export type PrescriptionDto = z.output<typeof prescriptionSchema>;
