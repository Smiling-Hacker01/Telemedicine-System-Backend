import {
  AuditOutcome,
  Prisma,
  UserRole,
  VerificationRequestStatus,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import {
  doctorsRepository,
  DoctorsRepository,
  type DoctorRecord,
} from "./doctors.repository.js";
import { auditService } from "../../shared/security/audit.service.js";
import { invalidateSearchCache } from "../search/search-cache.js";
import {
  ConflictError,
  DoctorProfileRequiredError,
  NotFoundError,
  VerificationRequestStateError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import {
  CreateDoctorProfileInput,
  UpdateDoctorProfileInput,
} from "./doctors.schemas.js";

/** The fields of an update that actually change the stored profile. */
export function changedProfileFields(
  current: DoctorRecord,
  input: UpdateDoctorProfileInput,
): string[] {
  const changed: string[] = [];
  if (
    input.licenseNumber !== undefined &&
    input.licenseNumber !== current.licenseNumber
  ) {
    changed.push("licenseNumber");
  }
  if (
    input.specialties !== undefined &&
    JSON.stringify(input.specialties) !== JSON.stringify(current.specialties)
  ) {
    changed.push("specialties");
  }
  if (
    input.experienceYears !== undefined &&
    input.experienceYears !== current.experienceYears
  ) {
    changed.push("experienceYears");
  }
  if (
    input.consultationFee !== undefined &&
    !current.consultationFee.equals(input.consultationFee)
  ) {
    changed.push("consultationFee");
  }
  if (input.bio !== undefined && input.bio !== current.bio) {
    changed.push("bio");
  }
  return changed;
}

export class DoctorsService {
  constructor(private repo: DoctorsRepository = doctorsRepository) {}

  async createProfile(
    userId: string,
    input: CreateDoctorProfileInput,
    meta: RequestMeta = {},
  ): Promise<DoctorRecord> {
    const existing = await this.repo.findByUserId(userId);
    if (existing) {
      throw new ConflictError(
        "A doctor profile already exists for this user account",
      );
    }

    const licenseConflict = await this.repo.findByLicense(input.licenseNumber);
    if (licenseConflict) {
      throw new ConflictError(
        "A doctor profile with this medical license number already exists",
      );
    }

    const doctor = await this.repo.createDoctor(userId, input);

    await auditService.record({
      actorId: userId,
      actorRole: UserRole.DOCTOR,
      action: "DOCTOR_PROFILE_CREATED",
      resourceType: "Doctor",
      resourceId: doctor.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: { licenseNumber: input.licenseNumber },
    });
    await invalidateSearchCache("doctor created");

    return doctor;
  }

  async getProfileByUserId(userId: string): Promise<DoctorRecord> {
    const doctor = await this.repo.findByUserId(userId);
    if (!doctor) {
      throw new DoctorProfileRequiredError();
    }
    return doctor;
  }

  /**
   * The public profile. A doctor who is not verified, or whose account is
   * deactivated, does not exist for the public (QA-14): the same 404 as an unknown id, so it reveals nothing.
   */
  async getPublicDoctor(id: string): Promise<DoctorRecord> {
    const doctor = await this.repo.findById(id);
    if (!doctor || !doctor.isVerified || !doctor.user.isActive) {
      throw new NotFoundError("Doctor", id);
    }
    return doctor;
  }

  /** Any doctor, verified or not, for an administrator. */
  async getDoctorForAdmin(id: string): Promise<DoctorRecord> {
    const doctor = await this.repo.findById(id);
    if (!doctor) {
      throw new NotFoundError("Doctor", id);
    }
    return doctor;
  }

  async updateProfile(
    userId: string,
    input: UpdateDoctorProfileInput,
    meta: RequestMeta = {},
  ): Promise<DoctorRecord> {
    const doctor = await this.repo.findByUserId(userId);
    if (!doctor) {
      throw new DoctorProfileRequiredError();
    }

    const changedFields = changedProfileFields(doctor, input);
    const licenseChanged = changedFields.includes("licenseNumber");
    if (licenseChanged) {
      // The reviewer must see the number they approve: no change mid-review.
      const underReview = await prisma.doctorVerificationRequest.findFirst({
        where: {
          doctorId: doctor.id,
          status: VerificationRequestStatus.SUBMITTED,
        },
        select: { id: true },
      });
      if (underReview) {
        throw new VerificationRequestStateError(
          "Your licence number can't change while a verification request is under review",
        );
      }
      const taken = await this.repo.findByLicense(input.licenseNumber!);
      if (taken && taken.id !== doctor.id) {
        throw new ConflictError(
          "A doctor profile with this medical license number already exists",
        );
      }
    }

    let updated: DoctorRecord;
    try {
      updated = await this.repo.updateDoctor(doctor.id, {
        ...input,
        // A new licence number has not been checked: the badge goes until it is.
        ...(licenseChanged ? { isVerified: false } : {}),
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        throw new ConflictError(
          "A doctor profile with this medical license number already exists",
        );
      }
      throw err;
    }

    if (licenseChanged && doctor.isVerified) {
      await auditService.record({
        actorId: userId,
        actorRole: UserRole.DOCTOR,
        action: "DOCTOR_VERIFICATION_RESET",
        resourceType: "Doctor",
        resourceId: doctor.id,
        outcome: AuditOutcome.SUCCESS,
        ...meta,
        metadata: { reason: "licence number changed" },
      });
    }

    // QA-36: field names only; the values are in the row itself.
    await auditService.record({
      actorId: userId,
      actorRole: UserRole.DOCTOR,
      action: "DOCTOR_PROFILE_UPDATED",
      resourceType: "Doctor",
      resourceId: doctor.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: { changedFields },
    });
    if (changedFields.length > 0) {
      await invalidateSearchCache("doctor profile updated");
    }

    return updated;
  }
}

export const doctorsService = new DoctorsService();
