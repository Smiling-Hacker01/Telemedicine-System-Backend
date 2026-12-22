import { UserRole, AuditOutcome } from "@prisma/client";
import {
  bookingsRepository,
  BookingsRepository,
  type BookedConsultation,
} from "./bookings.repository.js";
import { auditService } from "../../shared/security/audit.service.js";
import { invalidateSearchCache } from "../search/search-cache.js";
import { notificationsService } from "../notifications/notifications.service.js";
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
  RescheduleBookingInput,
  QueryBookingsInput,
} from "./bookings.schemas.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import { auditConsultationView } from "../consultations/consultation-audit.js";

type RequestingUser = { userId: string; role: UserRole };

export class BookingsService {
  constructor(
    private repo: BookingsRepository = bookingsRepository,
    private lifecycle: ConsultationLifecycleService = consultationLifecycle,
    private clock: Clock = systemClock,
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
    await invalidateSearchCache("slot booked");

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

  async getBookingById(
    bookingId: string,
    requestingUser: RequestingUser,
    meta: RequestMeta = {},
  ) {
    const consultation = await this.repo.findById(bookingId);
    if (!consultation) {
      throw new NotFoundError("Consultation", bookingId);
    }
    return this.authorizeView(consultation, requestingUser, meta);
  }

  /** The reference is what a patient reads out; the same access rules apply. */
  async getBookingByReference(
    reference: string,
    requestingUser: RequestingUser,
    meta: RequestMeta = {},
  ) {
    const consultation = await this.repo.findByBookingReference(reference);
    if (!consultation) {
      throw new NotFoundError("Consultation", reference);
    }
    return this.authorizeView(consultation, requestingUser, meta);
  }

  private async authorizeView(
    consultation: BookedConsultation,
    requestingUser: RequestingUser,
    meta: RequestMeta,
  ): Promise<BookedConsultation> {
    let denial: string | null = null;
    if (
      requestingUser.role === UserRole.PATIENT &&
      consultation.patientId !== requestingUser.userId
    ) {
      denial = "You can only view your own consultation bookings";
    } else if (
      requestingUser.role === UserRole.DOCTOR &&
      consultation.doctor.userId !== requestingUser.userId
    ) {
      denial = "You can only view consultations scheduled with you";
    }

    // QA-36: every read of a consultation is audited, a refused one too.
    await auditConsultationView(
      consultation.id,
      requestingUser,
      denial === null,
      meta,
      "bookings",
    );
    if (denial) throw new ForbiddenError(denial);

    return consultation;
  }

  async getMyBookings(
    requestingUser: RequestingUser,
    query: QueryBookingsInput,
  ) {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    let result: { items: BookedConsultation[]; total: number };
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
    await this.lifecycle.cancel(
      bookingId,
      requestingUser,
      input.cancellationReason,
      meta,
    );
    return this.repo.findByIdOrThrow(bookingId);
  }

  /** The patient moves their confirmed booking to another slot (D10). */
  async rescheduleBooking(
    bookingId: string,
    patientId: string,
    input: RescheduleBookingInput,
    meta: RequestMeta = {},
  ) {
    const booking = await this.repo.findById(bookingId);
    if (!booking) throw new NotFoundError("Consultation", bookingId);
    const audit = (
      outcome: AuditOutcome,
      metadata: Record<string, string | number>,
    ) =>
      auditService.record({
        actorId: patientId,
        actorRole: UserRole.PATIENT,
        action: "CONSULTATION_RESCHEDULED",
        resourceType: "Consultation",
        resourceId: bookingId,
        outcome,
        ...meta,
        metadata,
      });
    if (booking.patientId !== patientId) {
      await audit(AuditOutcome.FAILURE, { reason: "NOT_OWN_BOOKING" });
      throw new ForbiddenError("You can only reschedule your own bookings");
    }

    const moved = await this.repo.rescheduleAtomic({
      consultationId: bookingId,
      newSlotId: input.newSlotId,
      now: this.clock.now(),
    });

    await invalidateSearchCache("booking rescheduled");
    if (moved.expired) {
      await this.lifecycle.auditCancellation(
        moved.expired,
        { userId: null, role: "SYSTEM" },
        EXPIRY_REASON,
        { correlationId: meta.correlationId },
      );
    }
    await audit(AuditOutcome.SUCCESS, {
      fromSlotId: moved.from.slotId,
      fromStartTime: moved.from.startTime.toISOString(),
      toSlotId: moved.to.slotId,
      toStartTime: moved.to.startTime.toISOString(),
      rescheduleCount: moved.rescheduleCount,
    });
    await notificationsService.cancelReminders(bookingId, moved.from.startTime);
    await notificationsService.queue({
      kind: "booking.rescheduled",
      consultationId: bookingId,
      startsAt: moved.to.startTime.toISOString(),
    });
    await notificationsService.scheduleReminders({
      id: bookingId,
      scheduledStartTime: moved.to.startTime,
    });
    return this.repo.findByIdOrThrow(bookingId);
  }
}

export const bookingsService = new BookingsService();
