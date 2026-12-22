import { z } from "zod";
import { BloodGroup, Gender } from "@prisma/client";
import { isoDate, phone, text } from "../../shared/validation/schemas.js";

/** The oldest date of birth accepted (no one alive is older). */
export const MAX_AGE_YEARS = 130;

/** A past calendar date, at most MAX_AGE_YEARS ago. `today` is injectable for tests. */
export function isPlausibleDateOfBirth(
  value: string,
  today = new Date(),
): boolean {
  const todayIso = today.toISOString().slice(0, 10);
  const oldest = `${today.getUTCFullYear() - MAX_AGE_YEARS}${todayIso.slice(4)}`;
  return value <= todayIso && value >= oldest;
}

const dateOfBirth = isoDate("dateOfBirth").refine(
  (v) => isPlausibleDateOfBirth(v),
  `dateOfBirth must be in the past and within the last ${MAX_AGE_YEARS} years`,
);

/**
 * A partial update. A field that is left out is unchanged; `null` clears an
 * optional field. Unknown fields are refused, so a typo can't be ignored.
 */
export const updatePatientProfileSchema = z
  .object({
    firstName: text(1, 100).optional(),
    lastName: text(1, 100).optional(),
    phone: phone.nullable().optional(),
    dateOfBirth: dateOfBirth.nullable().optional(),
    gender: z.nativeEnum(Gender).nullable().optional(),
    bloodGroup: z.nativeEnum(BloodGroup).nullable().optional(),
    address: text(1, 500).nullable().optional(),
    emergencyContactName: text(1, 100).nullable().optional(),
    emergencyContactPhone: phone.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "At least one field must be provided",
  });

export type UpdatePatientProfileInput = z.infer<
  typeof updatePatientProfileSchema
>;
