import { AuditOutcome, UserRole } from "@prisma/client";
import {
  doctorsRepository,
  DoctorsRepository,
  type DoctorRecord,
} from "./doctors.repository.js";
import { auditService } from "../../shared/security/audit.service.js";
import { invalidateSearchCache } from "../search/search-cache.js";
import { ConflictError, NotFoundError } from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import {
  CreateDoctorProfileInput,
  UpdateDoctorProfileInput,
  VerifyDoctorInput,
} from "./doctors.schemas.js";

/** The fields of an update that actually change the stored profile. */
export function changedProfileFields(
  current: DoctorRecord,
  input: UpdateDoctorProfileInput,
): string[] {
  const changed: string[] = [];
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
      throw new NotFoundError("Doctor profile");
    }
    return doctor;
  }

  /**
   * The public profile. A doctor who is not verified does not exist for the
   * public (QA-14): the same 404 as an unknown id, so it reveals nothing.
   */
  async getPublicDoctor(id: string): Promise<DoctorRecord> {
    const doctor = await this.repo.findById(id);
    if (!doctor || !doctor.isVerified) {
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
      throw new NotFoundError("Doctor profile");
    }

    const changedFields = changedProfileFields(doctor, input);
    const updated = await this.repo.updateDoctor(doctor.id, input);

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

  async verifyDoctor(
    adminId: string,
    doctorId: string,
    input: VerifyDoctorInput,
    meta: RequestMeta = {},
  ): Promise<DoctorRecord> {
    const doctor = await this.repo.findById(doctorId);
    if (!doctor) {
      throw new NotFoundError("Doctor", doctorId);
    }

    const updated = await this.repo.updateDoctor(doctorId, {
      isVerified: input.isVerified,
    });

    await auditService.record({
      actorId: adminId,
      actorRole: UserRole.ADMIN,
      action: input.isVerified ? "DOCTOR_VERIFIED" : "DOCTOR_UNVERIFIED",
      resourceType: "Doctor",
      resourceId: doctorId,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: { previouslyVerified: doctor.isVerified },
    });
    await invalidateSearchCache("doctor verification changed");

    return updated;
  }
}

export const doctorsService = new DoctorsService();
