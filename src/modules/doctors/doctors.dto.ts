/**
 * What each audience may see of a doctor (QA-14, QA-32).
 *
 * - public (anyone, search, a booking's doctor): professional details only;
 *   never the account email or any personal profile field;
 * - own (the doctor, /doctors/me/profile): public + licence and record times;
 * - admin (verification work): own + the account email.
 */
import { z } from "zod";
import type { Doctor } from "@prisma/client";
import { dateTime, decimalString } from "../../shared/http/response-schemas.js";

export const publicDoctorSchema = z.object({
  id: z.string(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  specialties: z.array(z.string()),
  experienceYears: z.number().int(),
  consultationFee: decimalString,
  /** Average of the visible reviews; null until the first one. */
  rating: decimalString.nullable(),
  totalReviews: z.number().int(),
  bio: z.string().nullable(),
  isVerified: z.boolean(),
});

export const ownDoctorSchema = publicDoctorSchema.extend({
  userId: z.string(),
  licenseNumber: z.string(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

export const adminDoctorSchema = ownDoctorSchema.extend({
  email: z.string(),
});

export type PublicDoctorDto = z.output<typeof publicDoctorSchema>;
export type OwnDoctorDto = z.output<typeof ownDoctorSchema>;
export type AdminDoctorDto = z.output<typeof adminDoctorSchema>;

/** A doctor row with as much of its user as the caller loaded. */
export type DoctorWithUser = Doctor & {
  user?: {
    email?: string;
    profile?: { firstName: string; lastName: string } | null;
  } | null;
};

export function toPublicDoctor(d: DoctorWithUser): PublicDoctorDto {
  return {
    id: d.id,
    firstName: d.user?.profile?.firstName ?? null,
    lastName: d.user?.profile?.lastName ?? null,
    specialties: d.specialties,
    experienceYears: d.experienceYears,
    consultationFee: d.consultationFee.toFixed(2),
    rating: d.rating?.toFixed(2) ?? null,
    totalReviews: d.totalReviews,
    bio: d.bio,
    isVerified: d.isVerified,
  };
}

export function toOwnDoctor(d: DoctorWithUser): OwnDoctorDto {
  return {
    ...toPublicDoctor(d),
    userId: d.userId,
    licenseNumber: d.licenseNumber,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

export function toAdminDoctor(
  d: DoctorWithUser & { user: { email: string } },
): AdminDoctorDto {
  return { ...toOwnDoctor(d), email: d.user.email };
}

/** The relation select that feeds `toPublicDoctor` without loading private fields. */
export const publicDoctorUserSelect = {
  select: { profile: { select: { firstName: true, lastName: true } } },
} as const;
