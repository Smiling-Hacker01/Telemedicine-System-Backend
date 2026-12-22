import { AuditOutcome, Prisma, UserRole, type Profile } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { auditService } from "../../shared/security/audit.service.js";
import { NotFoundError } from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import type { UpdatePatientProfileInput } from "./patients.schemas.js";

type ProfileField = keyof UpdatePatientProfileInput;

/** `YYYY-MM-DD` of a `@db.Date` value, or null. */
function dateOnly(d: Date | null): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

/** The fields of an update that differ from the stored profile. */
export function changedPatientFields(
  current: Profile,
  input: UpdatePatientProfileInput,
): ProfileField[] {
  const changed: ProfileField[] = [];
  for (const key of Object.keys(input) as ProfileField[]) {
    const next = input[key];
    if (next === undefined) continue;
    const now =
      key === "dateOfBirth" ? dateOnly(current.dateOfBirth) : current[key];
    if (now !== next) changed.push(key);
  }
  return changed;
}

/** The Prisma update for the changed fields only. */
export function toProfileUpdate(
  input: UpdatePatientProfileInput,
  fields: ProfileField[],
): Prisma.ProfileUpdateInput {
  const data: Record<string, unknown> = {};
  for (const key of fields) {
    const value = input[key];
    data[key] =
      key === "dateOfBirth" && typeof value === "string"
        ? new Date(`${value}T00:00:00.000Z`)
        : value;
  }
  return data as Prisma.ProfileUpdateInput;
}

export class PatientsService {
  async getProfile(userId: string): Promise<Profile> {
    const profile = await prisma.profile.findUnique({ where: { userId } });
    if (!profile) throw new NotFoundError("Profile");
    return profile;
  }

  /**
   * Updates the caller's profile. The profile is personal data, so every
   * change is audited, with the names of the changed fields only (QA-36).
   */
  async updateProfile(
    userId: string,
    input: UpdatePatientProfileInput,
    meta: RequestMeta = {},
  ): Promise<Profile> {
    const current = await this.getProfile(userId);
    const changedFields = changedPatientFields(current, input);
    const updated =
      changedFields.length === 0
        ? current
        : await prisma.profile.update({
            where: { userId },
            data: toProfileUpdate(input, changedFields),
          });

    await auditService.record({
      actorId: userId,
      actorRole: UserRole.PATIENT,
      action: "PATIENT_PROFILE_UPDATED",
      resourceType: "Profile",
      resourceId: current.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: { changedFields },
    });
    return updated;
  }
}

export const patientsService = new PatientsService();
