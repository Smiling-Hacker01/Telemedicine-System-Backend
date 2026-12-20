import {
  ConsultationStatus,
  PaymentStatus,
  Prisma,
  UserRole,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { consultationViewInclude } from "../consultations/consultations.dto.js";
import { doctorWithUserInclude } from "../doctors/doctors.repository.js";
import type {
  AdminBookingsQueryInput,
  AdminDoctorsQueryInput,
  AuditQueryInput,
} from "./admin.schemas.js";

function pageMeta(page: number, limit: number, total: number) {
  return { page, limit, total, totalPages: Math.ceil(total / limit) };
}

function timeRange(from?: string, to?: string) {
  if (!from && !to) return undefined;
  return {
    ...(from ? { gte: new Date(from) } : {}),
    ...(to ? { lte: new Date(to) } : {}),
  };
}

/** What the admin booking list shows: both parties, never the notes. */
const adminBookingInclude = {
  doctor: consultationViewInclude.doctor,
  patient: consultationViewInclude.patient,
  slot: true,
  payment: true,
  prescription: consultationViewInclude.prescription,
} satisfies Prisma.ConsultationInclude;

export class AdminService {
  /**
   * Computes system-wide operational KPIs and analytics for administrators
   */
  async getDashboardAnalytics() {
    const [
      totalPatients,
      totalDoctors,
      verifiedDoctors,
      consultationsByStatus,
      totalRevenueResult,
      recentBookings,
    ] = await Promise.all([
      // 1. Total patients
      prisma.user.count({ where: { role: UserRole.PATIENT } }),

      // 2. Total doctors
      prisma.doctor.count(),

      // 3. Verified doctors
      prisma.doctor.count({ where: { isVerified: true } }),

      // 4. Consultation breakdown by status
      prisma.consultation.groupBy({
        by: ["status"],
        _count: { _all: true },
      }),

      // 5. Total revenue (sum of successful payments)
      prisma.payment.aggregate({
        where: { status: PaymentStatus.SUCCESS },
        _sum: { amount: true },
        _count: { _all: true },
      }),

      // 6. Recent bookings
      prisma.consultation.findMany({
        take: 10,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        include: adminBookingInclude,
      }),
    ]);

    // Aggregate status counts
    const statusCounts: Record<string, number> = {
      [ConsultationStatus.PENDING_PAYMENT]: 0,
      [ConsultationStatus.SCHEDULED]: 0,
      [ConsultationStatus.IN_PROGRESS]: 0,
      [ConsultationStatus.COMPLETED]: 0,
      [ConsultationStatus.CANCELLED]: 0,
      [ConsultationStatus.NO_SHOW]: 0,
    };

    let totalConsultations = 0;
    for (const group of consultationsByStatus) {
      statusCounts[group.status] = group._count._all;
      totalConsultations += group._count._all;
    }

    const completed = statusCounts[ConsultationStatus.COMPLETED] || 0;
    const completionRate =
      totalConsultations > 0
        ? ((completed / totalConsultations) * 100).toFixed(2) + "%"
        : "0.00%";

    return {
      overview: {
        totalPatients,
        totalDoctors,
        verifiedDoctors,
        totalConsultations,
        completionRate,
        // Always a 2-dp string, "0.00" when nothing has been paid (QA-52).
        totalRevenue: (
          totalRevenueResult._sum.amount ?? new Prisma.Decimal(0)
        ).toFixed(2),
        totalSuccessfulTransactions: totalRevenueResult._count._all,
      },
      consultationBreakdown: statusCounts,
      recentBookings,
    };
  }

  /**
   * Queries paginated audit logs for compliance reviews
   */
  async getAuditLogs(filters: AuditQueryInput) {
    const { page, limit } = filters;
    const skip = (page - 1) * limit;

    const where: Prisma.AuditLogWhereInput = {
      outcome: filters.outcome,
      timestamp: timeRange(filters.from, filters.to),
      action: filters.action
        ? { contains: filters.action, mode: "insensitive" as const }
        : undefined,
      resourceType: filters.resourceType,
      actorId: filters.actorId,
    };

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ timestamp: "desc" }, { id: "asc" }],
        include: {
          user: {
            select: {
              email: true,
              role: true,
              profile: {
                select: {
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
      }),
      prisma.auditLog.count({ where }),
    ]);

    return { logs, meta: pageMeta(page, limit, total) };
  }

  /**
   * Every doctor, verified or not: the verification queue (`verified=false`)
   * and the directory. Oldest first, so the queue is worked in order (QA-42).
   */
  async listDoctors(filters: AdminDoctorsQueryInput) {
    const { page, limit, q } = filters;
    const contains = q ? { contains: q, mode: "insensitive" as const } : null;
    const where: Prisma.DoctorWhereInput = {
      isVerified: filters.verified,
      ...(contains
        ? {
            OR: [
              { licenseNumber: contains },
              { user: { email: contains } },
              { user: { profile: { firstName: contains } } },
              { user: { profile: { lastName: contains } } },
            ],
          }
        : {}),
    };
    const [doctors, total] = await Promise.all([
      prisma.doctor.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: doctorWithUserInclude,
      }),
      prisma.doctor.count({ where }),
    ]);
    return { doctors, meta: pageMeta(page, limit, total) };
  }

  /** Every booking, newest appointment first, for operations (QA-42). */
  async listBookings(filters: AdminBookingsQueryInput) {
    const { page, limit } = filters;
    const where: Prisma.ConsultationWhereInput = {
      status: filters.status,
      doctorId: filters.doctorId,
      patientId: filters.patientId,
      scheduledStartTime: timeRange(filters.from, filters.to),
    };
    const [bookings, total] = await Promise.all([
      prisma.consultation.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ scheduledStartTime: "desc" }, { id: "asc" }],
        include: adminBookingInclude,
      }),
      prisma.consultation.count({ where }),
    ]);
    return { bookings, meta: pageMeta(page, limit, total) };
  }
}

export const adminService = new AdminService();
