import { z } from "zod";
import { money, text } from "../../shared/validation/schemas.js";

const specialties = z
  .array(text(2, 100))
  .min(1, "At least one specialty is required")
  .max(20, "At most 20 specialties are allowed")
  .refine(
    (list) => new Set(list.map((s) => s.toLowerCase())).size === list.length,
    "Specialties must be unique",
  );

const experienceYears = z.number().int().min(0).max(70);

export const createDoctorProfileSchema = z.object({
  licenseNumber: text(3, 100),
  specialties,
  experienceYears,
  consultationFee: money("consultationFee"),
  bio: text(1, 2000).optional(),
});

export const updateDoctorProfileSchema = z
  .object({
    specialties: specialties.optional(),
    experienceYears: experienceYears.optional(),
    consultationFee: money("consultationFee").optional(),
    bio: text(1, 2000).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "At least one field must be provided",
  });

export const verifyDoctorSchema = z.object({
  isVerified: z.boolean(),
});

export type CreateDoctorProfileInput = z.infer<
  typeof createDoctorProfileSchema
>;
export type UpdateDoctorProfileInput = z.infer<
  typeof updateDoctorProfileSchema
>;
export type VerifyDoctorInput = z.infer<typeof verifyDoctorSchema>;
