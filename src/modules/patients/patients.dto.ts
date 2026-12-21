import { z } from "zod";
import { BloodGroup, Gender, type Profile } from "@prisma/client";
import { calendarDate, dateTime } from "../../shared/http/response-schemas.js";

/** A patient's own profile. Served only to the patient (it is PII). */
export const patientProfileSchema = z.object({
  firstName: z.string(),
  lastName: z.string(),
  phone: z.string().nullable(),
  dateOfBirth: calendarDate.nullable(),
  gender: z.nativeEnum(Gender).nullable(),
  bloodGroup: z.nativeEnum(BloodGroup).nullable(),
  address: z.string().nullable(),
  emergencyContactName: z.string().nullable(),
  emergencyContactPhone: z.string().nullable(),
  updatedAt: dateTime,
});

export type PatientProfileDto = z.output<typeof patientProfileSchema>;

export function toPatientProfile(p: Profile): PatientProfileDto {
  return {
    firstName: p.firstName,
    lastName: p.lastName,
    phone: p.phone,
    dateOfBirth: p.dateOfBirth,
    gender: p.gender,
    bloodGroup: p.bloodGroup,
    address: p.address,
    emergencyContactName: p.emergencyContactName,
    emergencyContactPhone: p.emergencyContactPhone,
    updatedAt: p.updatedAt,
  };
}
