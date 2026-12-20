import { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";

/** The user fields any doctor view may need; the DTOs decide what goes out. */
const withUser = {
  user: {
    select: {
      email: true,
      profile: { select: { firstName: true, lastName: true } },
    },
  },
} satisfies Prisma.DoctorInclude;

export type DoctorRecord = Prisma.DoctorGetPayload<{
  include: typeof withUser;
}>;

export type DoctorProfileChanges = Partial<{
  specialties: string[];
  experienceYears: number;
  consultationFee: number;
  bio: string;
  isVerified: boolean;
}>;

export class DoctorsRepository {
  async findByUserId(userId: string): Promise<DoctorRecord | null> {
    return prisma.doctor.findUnique({ where: { userId }, include: withUser });
  }

  async findById(id: string): Promise<DoctorRecord | null> {
    return prisma.doctor.findUnique({ where: { id }, include: withUser });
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
      include: withUser,
    });
  }

  async updateDoctor(
    id: string,
    data: DoctorProfileChanges,
  ): Promise<DoctorRecord> {
    return prisma.doctor.update({
      where: { id },
      data: {
        specialties: data.specialties,
        experienceYears: data.experienceYears,
        consultationFee:
          data.consultationFee !== undefined
            ? new Prisma.Decimal(data.consultationFee)
            : undefined,
        bio: data.bio,
        isVerified: data.isVerified,
      },
      include: withUser,
    });
  }
}

export const doctorsRepository = new DoctorsRepository();
