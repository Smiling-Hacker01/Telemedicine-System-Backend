import { z } from "zod";
import { ConsultationStatus } from "@prisma/client";
import { text } from "../../shared/validation/schemas.js";

export const updateConsultationStatusSchema = z.object({
  status: z.nativeEnum(ConsultationStatus),
  notes: text(1, 2000).optional(),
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
