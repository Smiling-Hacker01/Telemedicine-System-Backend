import { z } from "zod";
import { pagination, text, uuid } from "../../shared/validation/schemas.js";

export const medicationItemSchema = z.object({
  name: text(1, 200),
  dosage: text(1, 100),
  frequency: text(1, 200),
  durationDays: z
    .number()
    .int()
    .positive("durationDays must be a positive integer")
    .max(365, "durationDays must be at most 365"),
  instructions: text(1, 1000).optional(),
});

const content = {
  diagnosis: text(2, 2000),
  medications: z
    .array(medicationItemSchema)
    .min(1, "At least one medication must be prescribed")
    .max(30, "At most 30 medications per prescription"),
  advice: text(1, 2000).optional(),
};

export const createPrescriptionSchema = z.object({
  consultationId: uuid("consultationId"),
  ...content,
});

/** The whole new version, not a patch: what is left out is gone. */
export const amendPrescriptionSchema = z.object({
  ...content,
  reason: text(5, 1000),
});

export const myPrescriptionsQuerySchema = z.object(pagination(50, 20));

export const verifyPrescriptionParams = z.object({
  id: uuid("id"),
  signatureDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "signatureDigest must be 64 hex characters"),
});

export type MedicationItem = z.infer<typeof medicationItemSchema>;
export type CreatePrescriptionInput = z.infer<typeof createPrescriptionSchema>;
export type AmendPrescriptionInput = z.infer<typeof amendPrescriptionSchema>;
export type PrescriptionContent = Pick<
  CreatePrescriptionInput,
  "diagnosis" | "medications" | "advice"
>;
