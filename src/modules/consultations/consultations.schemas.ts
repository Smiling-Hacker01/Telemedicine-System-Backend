import { z } from "zod";
import { ConsultationStatus } from "@prisma/client";
import { text } from "../../shared/validation/schemas.js";

export const updateConsultationStatusSchema = z
  .object({
    status: z.nativeEnum(ConsultationStatus),
    notes: text(1, 2000).optional(),
    /** Required when status is CANCELLED. */
    cancellationReason: text(5, 500).optional(),
    /** Admin only: confirms an unpaid booking by hand; recorded in the audit log. */
    overrideReason: text(5, 500).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.status === ConsultationStatus.CANCELLED && !v.cancellationReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cancellationReason"],
        message: "cancellationReason is required when cancelling",
      });
    }
  });

export const updateConsultationNotesSchema = z.object({
  notes: text(1, 2000),
});

export type UpdateConsultationStatusInput = z.infer<
  typeof updateConsultationStatusSchema
>;
export type UpdateConsultationNotesInput = z.infer<
  typeof updateConsultationNotesSchema
>;
