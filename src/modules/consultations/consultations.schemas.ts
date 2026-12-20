import { z } from "zod";
import { ConsultationStatus } from "@prisma/client";
import { text } from "../../shared/validation/schemas.js";

/**
 * Strict: clinical notes have their own endpoint and rules (QA-39), so a
 * `notes` field here is rejected rather than silently dropped.
 */
export const updateConsultationStatusSchema = z
  .object({
    status: z.nativeEnum(ConsultationStatus),
    /** Required when status is CANCELLED. */
    cancellationReason: text(5, 500).optional(),
    /** Admin only: confirms an unpaid booking by hand; recorded in the audit log. */
    overrideReason: text(5, 500).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.status === ConsultationStatus.CANCELLED && !v.cancellationReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cancellationReason"],
        message: "cancellationReason is required when cancelling",
      });
    }
  });

export const updateConsultationNotesSchema = z
  .object({
    clinicalNotes: text(1, 5000),
  })
  .strict();

export type UpdateConsultationStatusInput = z.infer<
  typeof updateConsultationStatusSchema
>;
export type UpdateConsultationNotesInput = z.infer<
  typeof updateConsultationNotesSchema
>;
