import { z } from "zod";
import { VerificationRequestStatus } from "@prisma/client";
import { pagination, text, uuid } from "../../shared/validation/schemas.js";

/** The earliest registration year accepted (no practising doctor registered before it). */
export const MIN_REGISTRATION_YEAR = 1950;

const registrationYear = z
  .number()
  .int()
  .min(MIN_REGISTRATION_YEAR)
  .refine(
    (y) => y <= new Date().getUTCFullYear(),
    "registrationYear can't be in the future",
  );

/** Fields a doctor fills in. `null` clears a field of a draft. */
const draftFields = {
  registrationCouncil: text(2, 200).nullable().optional(),
  registrationYear: registrationYear.nullable().optional(),
  licenseFileId: uuid("licenseFileId").nullable().optional(),
  degreeFileId: uuid("degreeFileId").nullable().optional(),
  governmentIdFileId: uuid("governmentIdFileId").nullable().optional(),
};

/** Starts a draft; every field may come later. An empty body is allowed. */
export const createVerificationRequestSchema = z.preprocess(
  // Fastify passes `null` when the request has no body.
  (value) => value ?? {},
  z.object(draftFields).strict(),
);

export const updateVerificationRequestSchema = z
  .object(draftFields)
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "At least one field must be provided",
  });

/** A reason the doctor will read: specific enough to act on. */
const reviewReason = text(10, 1000);

export const approveVerificationSchema = z.preprocess(
  (value) => value ?? {},
  z.object({ note: text(1, 1000).optional() }).strict(),
);

export const rejectVerificationSchema = z
  .object({ reason: reviewReason })
  .strict();

export const revokeVerificationSchema = z
  .object({ reason: reviewReason })
  .strict();

/** The admin queue. Without a status it shows what is waiting (SUBMITTED). */
export const adminVerificationQuerySchema = z.object({
  ...pagination(100, 20),
  status: z
    .nativeEnum(VerificationRequestStatus)
    .default(VerificationRequestStatus.SUBMITTED),
  doctorId: uuid("doctorId").optional(),
});

export type CreateVerificationRequestInput = z.infer<
  typeof createVerificationRequestSchema
>;
export type UpdateVerificationRequestInput = z.infer<
  typeof updateVerificationRequestSchema
>;
export type ApproveVerificationInput = z.infer<
  typeof approveVerificationSchema
>;
export type RejectVerificationInput = z.infer<typeof rejectVerificationSchema>;
export type RevokeVerificationInput = z.infer<typeof revokeVerificationSchema>;
export type AdminVerificationQueryInput = z.infer<
  typeof adminVerificationQuerySchema
>;
