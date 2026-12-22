import { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";

/**
 * Who the public can find and book: verified doctors whose account is active.
 * (An administrator deactivating a doctor must also take them off the site.)
 */
export const PUBLIC_DOCTOR = {
  isVerified: true,
  user: { isActive: true },
} satisfies Prisma.DoctorWhereInput;

/** The user fields any doctor view may need; the DTOs decide what goes out. */
export const doctorWithUserInclude = {
  user: {
    select: {
      email: true,
      isActive: true,
      profile: { select: { firstName: true, lastName: true } },
    },
  },
} satisfies Prisma.DoctorInclude;

export type DoctorRecord = Prisma.DoctorGetPayload<{
  include: typeof doctorWithUserInclude;
}>;

export type DoctorProfileChanges = Partial<{
  licenseNumber: string;
  specialties: string[];
  experienceYears: number;
  consultationFee: number;
  bio: string;
  isVerified: boolean;
}>;

export class DoctorsRepository {
  async findByUserId(userId: string): Promise<DoctorRecord | null> {
    return prisma.doctor.findUnique({
      where: { userId },
      include: doctorWithUserInclude,
    });
  }

  async findById(id: string): Promise<DoctorRecord | null> {
    return prisma.doctor.findUnique({
      where: { id },
      include: doctorWithUserInclude,
    });
  }

  async findByLicense(licenseNumber: string) {
    return prisma.doctor.findUnique({
      where: { licenseNumber },
      select: { id: true },
    });
  }

  async createDoctor(
    userId: string,
    data: {
      licenseNumber: string;
      specialties: string[];
      experienceYears: number;
      consultationFee: number;
      bio?: string;
    },
  ): Promise<DoctorRecord> {
    return prisma.doctor.create({
      data: {
        userId,
        licenseNumber: data.licenseNumber,
        specialties: data.specialties,
        experienceYears: data.experienceYears,
        consultationFee: new Prisma.Decimal(data.consultationFee),
        bio: data.bio,
      },
      include: doctorWithUserInclude,
    });
  }

  async updateDoctor(
    id: string,
    data: DoctorProfileChanges,
  ): Promise<DoctorRecord> {
    return prisma.doctor.update({
      where: { id },
      data: {
        licenseNumber: data.licenseNumber,
        specialties: data.specialties,
        experienceYears: data.experienceYears,
        consultationFee:
          data.consultationFee !== undefined
            ? new Prisma.Decimal(data.consultationFee)
            : undefined,
        bio: data.bio,
        isVerified: data.isVerified,
      },
      include: doctorWithUserInclude,
    });
  }
}

export const doctorsRepository = new DoctorsRepository();
