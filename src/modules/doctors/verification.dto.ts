import { z } from "zod";
import {
  FileStatus,
  VerificationRequestStatus,
  type DoctorVerificationRequest,
  type FileUpload,
} from "@prisma/client";
import { dateTime } from "../../shared/http/response-schemas.js";

/** A document's metadata. The bytes are fetched via /files/:id/download. */
export const verificationDocumentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nullable(),
  status: z.nativeEnum(FileStatus),
});

/** What the doctor sees of their own request. */
export const verificationRequestSchema = z.object({
  id: z.string(),
  doctorId: z.string(),
  status: z.nativeEnum(VerificationRequestStatus),
  registrationCouncil: z.string().nullable(),
  registrationYear: z.number().int().nullable(),
  licenseNumber: z.string().nullable(),
  licenseFile: verificationDocumentSchema.nullable(),
  degreeFile: verificationDocumentSchema.nullable(),
  governmentIdFile: verificationDocumentSchema.nullable(),
  submittedAt: dateTime.nullable(),
  reviewedAt: dateTime.nullable(),
  rejectionReason: z.string().nullable(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

/** The reviewer's view: the request plus who the doctor is now. */
export const adminVerificationRequestSchema = verificationRequestSchema.extend({
  reviewedById: z.string().nullable(),
  doctor: z.object({
    id: z.string(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    email: z.string(),
    /** The licence number on the profile today (may differ from the request's). */
    currentLicenseNumber: z.string(),
    isVerified: z.boolean(),
  }),
});

export type VerificationRequestDto = z.output<typeof verificationRequestSchema>;
export type AdminVerificationRequestDto = z.output<
  typeof adminVerificationRequestSchema
>;

export type RequestWithFiles = DoctorVerificationRequest & {
  licenseFile: FileUpload | null;
  degreeFile: FileUpload | null;
  governmentIdFile: FileUpload | null;
};

export type RequestWithDoctor = RequestWithFiles & {
  doctor: {
    id: string;
    licenseNumber: string;
    isVerified: boolean;
    user: {
      email: string;
      profile: { firstName: string; lastName: string } | null;
    };
  };
};

function toDocument(f: FileUpload | null) {
  return f
    ? {
        id: f.id,
        filename: f.filename,
        contentType: f.contentType,
        sizeBytes: f.sizeBytes,
        status: f.status,
      }
    : null;
}

export function toVerificationRequest(
  r: RequestWithFiles,
): VerificationRequestDto {
  return {
    id: r.id,
    doctorId: r.doctorId,
    status: r.status,
    registrationCouncil: r.registrationCouncil,
    registrationYear: r.registrationYear,
    licenseNumber: r.licenseNumber,
    licenseFile: toDocument(r.licenseFile),
    degreeFile: toDocument(r.degreeFile),
    governmentIdFile: toDocument(r.governmentIdFile),
    submittedAt: r.submittedAt,
    reviewedAt: r.reviewedAt,
    rejectionReason: r.rejectionReason,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function toAdminVerificationRequest(
  r: RequestWithDoctor,
): AdminVerificationRequestDto {
  return {
    ...toVerificationRequest(r),
    reviewedById: r.reviewedById,
    doctor: {
      id: r.doctor.id,
      firstName: r.doctor.user.profile?.firstName ?? null,
      lastName: r.doctor.user.profile?.lastName ?? null,
      email: r.doctor.user.email,
      currentLicenseNumber: r.doctor.licenseNumber,
      isVerified: r.doctor.isVerified,
    },
  };
}
