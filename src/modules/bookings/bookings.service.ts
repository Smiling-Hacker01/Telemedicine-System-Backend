import { UserRole, AuditOutcome } from "@prisma/client";
import {
  bookingsRepository,
  BookingsRepository,
} from "./bookings.repository.js";
import { auditService } from "../../shared/security/audit.service.js";
import { consultationBookingsCounter } from "../../infrastructure/observability/metrics.js";
import {
  NotFoundError,
  ForbiddenError,
  DoctorProfileRequiredError,
} from "../../shared/errors/app-error.js";
import {
  consultationLifecycle,
  ConsultationLifecycleService,
  EXPIRY_REASON,
  type RequestMeta,
} from "../consultations/consultation-lifecycle.service.js";
import {
  CreateBookingInput,
  CancelBookingInput,
  QueryBookingsInput,
} from "./bookings.schemas.js";

type RequestingUser = { userId: string; role: UserRole };

export class BookingsService {
  constructor(
    private repo: BookingsRepository = bookingsRepository,
    private lifecycle: ConsultationLifecycleService = consultationLifecycle,
  ) {}

  async createBooking(
    patientId: string,
    input: CreateBookingInput,
    meta: RequestMeta = {},
  ) {
    const { consultation, expired } = await this.repo.createBookingAtomic({
      patientId,
      slotId: input.slotId,
      consultationType: input.consultationType,
      notes: input.notes,
    });

    consultationBookingsCounter.inc({ status: consultation.status });

    if (expired) {
      await this.lifecycle.auditCancellation(
        expired,
        { userId: null, role: "SYSTEM" },
        EXPIRY_REASON,
        { correlationId: meta.correlationId },
      );
    }

    await auditService.record({
      actorId: patientId,
      actorRole: UserRole.PATIENT,
      action: "CONSULTATION_BOOKING_CREATED",
      resourceType: "Consultation",
      resourceId: consultation.id,
      outcome: AuditOutcome.SUCCESS,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      correlationId: meta.correlationId,
      metadata: {
        bookingReference: consultation.bookingReference,
        doctorId: consultation.doctorId,
        slotId: consultation.slotId,
        paymentDueAt: consultation.paymentDueAt?.toISOString(),
      },
    });

    return consultation;
  }

  async getBookingById(bookingId: string, requestingUser: RequestingUser) {
    const consultation = await this.repo.findById(bookingId);
    if (!consultation) {
      throw new NotFoundError("Consultation", bookingId);
    }

    if (
      requestingUser.role === UserRole.PATIENT &&
      consultation.patientId !== requestingUser.userId
    ) {
      throw new ForbiddenError(
        "You can only view your own consultation bookings",
      );
    }

    if (
      requestingUser.role === UserRole.DOCTOR &&
      consultation.doctor.userId !== requestingUser.userId
    ) {
      throw new ForbiddenError(
        "You can only view consultations scheduled with you",
      );
    }

    return consultation;
  }

  async getMyBookings(
    requestingUser: RequestingUser,
    query: QueryBookingsInput,
  ) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    let result: { items: unknown[]; total: number };
    if (requestingUser.role === UserRole.DOCTOR) {
      // QA-03: resolve the doctor profile from the user, not from a booking id.
      const doctorId = await this.repo.findDoctorIdByUserId(
        requestingUser.userId,
      );
      if (!doctorId) throw new DoctorProfileRequiredError();
      result = await this.repo.findBookingsByDoctor(
        doctorId,
        skip,
        limit,
        query.status,
      );
    } else {
      result = await this.repo.findBookingsByPatient(
        requestingUser.userId,
        skip,
        limit,
        query.status,
      );
    }

    return {
      items: result.items,
      meta: {
        page,
        limit,
        total: result.total,
        totalPages: Math.ceil(result.total / limit),
      },
    };
  }

  async cancelBooking(
    bookingId: string,
    requestingUser: RequestingUser,
    input: CancelBookingInput,
    meta: RequestMeta = {},
  ) {
    return this.lifecycle.cancel(
      bookingId,
      requestingUser,
      input.cancellationReason,
      meta,
    );
  }
}

export const bookingsService = new BookingsService();
