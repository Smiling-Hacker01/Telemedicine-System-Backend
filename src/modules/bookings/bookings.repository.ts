import {
  Prisma,
  SlotStatus,
  ConsultationStatus,
  ConsultationType,
  PaymentStatus,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import {
  ConcurrencyConflictError,
  DoctorNotVerifiedError,
  NotFoundError,
  SlotUnavailableError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import {
  isTransientDatabaseError,
  isUniqueViolation,
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import { randomCrockford } from "../../shared/utils/random.js";
import {
  consultationLifecycle,
  type CancelOutcome,
} from "../consultations/consultation-lifecycle.service.js";

export interface BookingTxParams {
  patientId: string;
  slotId: string;
  consultationType: ConsultationType;
  notes?: string;
}

const bookingInclude = {
  doctor: {
    include: { user: { select: { email: true, profile: true } } },
  },
  slot: true,
} satisfies Prisma.ConsultationInclude;

const detailInclude = {
  doctor: {
    include: { user: { select: { email: true, profile: true } } },
  },
  patient: { select: { id: true, email: true, profile: true } },
  slot: true,
  prescription: true,
  payment: true,
} satisfies Prisma.ConsultationInclude;

export type BookedConsultation = Prisma.ConsultationGetPayload<{
  include: typeof bookingInclude;
}>;

export interface BookingResult {
  consultation: BookedConsultation;
  /** An unpaid booking whose hold had expired and was cancelled to make room. */
  expired: CancelOutcome | null;
}

/** `AMR-YYYYMMDD-XXXXXXXX`, 8 Crockford base32 characters from a CSPRNG (QA-46). */
export function generateBookingReference(now = new Date()): string {
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  return `AMR-${date}-${randomCrockford(8)}`;
}

interface LockedSlot {
  id: string;
  doctorId: string;
  startTime: Date;
  endTime: Date;
  status: SlotStatus;
  heldUntil: Date | null;
}

export class BookingsRepository {
  /** Test seam: replace to force reference collisions. */
  referenceGenerator: (now: Date) => string = generateBookingReference;

  /**
   * Books a slot. Runs at Read Committed with the slot row locked
   * (`FOR UPDATE`), so concurrent bookings of one slot queue on that lock and
   * each sees the previous one's committed result. The partial-unique
   * `activeSlotId` column is a second guarantee of one active booking per
   * slot (QA-49). The whole transaction is retried on serialization failures,
   * deadlocks and booking-reference collisions (QA-26, QA-46).
   */
  async createBookingAtomic(params: BookingTxParams): Promise<BookingResult> {
    try {
      return await withTransactionRetry(
        () =>
          prisma.$transaction((tx) => this.bookInTx(tx, params), {
            isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
            ...TX_LIMITS,
          }),
        {
          attempts: 4,
          retryIf: (err) => isUniqueViolation(err, "bookingReference"),
          // Overload stays as is (the error handler answers 503).
          onExhausted: (err) =>
            isTransientDatabaseError(err)
              ? err
              : new ConcurrencyConflictError(
                  "The booking could not be completed because of concurrent activity. Please retry.",
                ),
        },
      );
    } catch (err) {
      // Defence in depth: the slot lock already serialises bookings.
      if (isUniqueViolation(err, "activeSlotId")) {
        throw new SlotUnavailableError();
      }
      throw err;
    }
  }

  private async bookInTx(
    tx: Prisma.TransactionClient,
    params: BookingTxParams,
  ): Promise<BookingResult> {
    const now = new Date();

    // 1. Lock the slot. Lock order: slot -> consultation -> payment.
    const rows = await tx.$queryRaw<LockedSlot[]>`
      SELECT id, "doctorId", "startTime", "endTime", status, "heldUntil"
      FROM availability_slots
      WHERE id = ${params.slotId}::uuid
      FOR UPDATE`;
    const slot = rows[0];
    if (!slot) throw new NotFoundError("AvailabilitySlot", params.slotId);

    // 2. Only verified doctors take bookings (QA-15).
    const doctor = await tx.doctor.findUnique({
      where: { id: slot.doctorId },
      select: { id: true, consultationFee: true, isVerified: true },
    });
    if (!doctor) throw new NotFoundError("Doctor", slot.doctorId);
    if (!doctor.isVerified) throw new DoctorNotVerifiedError();

    // 3. Slot state and time.
    if (slot.status === SlotStatus.CANCELLED) throw new SlotUnavailableError();
    if (new Date(slot.startTime).getTime() <= now.getTime()) {
      throw new ValidationError("Cannot book a slot in the past");
    }

    // 4. The active booking (if any) decides availability, not the slot flag.
    let expired: CancelOutcome | null = null;
    const active = await tx.consultation.findUnique({
      where: { activeSlotId: slot.id },
      select: { id: true },
    });
    if (active) {
      // An unpaid booking past its payment hold gives the slot up (QA-20).
      expired = await consultationLifecycle.expireLocked(tx, active.id, now);
      if (!expired) throw new SlotUnavailableError();
    } else if (
      slot.status === SlotStatus.HELD &&
      (slot.heldUntil === null || slot.heldUntil.getTime() > now.getTime())
    ) {
      throw new SlotUnavailableError();
    }

    // 5. Claim the slot.
    await tx.availabilitySlot.update({
      where: { id: slot.id },
      data: { status: SlotStatus.BOOKED, heldUntil: null },
    });

    // 6. Create the booking and its payment.
    const bookingReference = this.referenceGenerator(now);
    const consultation = await tx.consultation.create({
      data: {
        bookingReference,
        patientId: params.patientId,
        doctorId: slot.doctorId,
        slotId: slot.id,
        activeSlotId: slot.id,
        paymentDueAt: new Date(
          now.getTime() + env.PAYMENT_HOLD_MINUTES * 60_000,
        ),
        status: ConsultationStatus.PENDING_PAYMENT,
        consultationType: params.consultationType,
        scheduledStartTime: slot.startTime,
        scheduledEndTime: slot.endTime,
        meetingLink: `https://meet.amrutam.co.in/room/${bookingReference}`,
        notes: params.notes,
      },
      include: bookingInclude,
    });

    // One payment per consultation, so its id makes a stable key; the
    // client's Idempotency-Key is scoped to the HTTP request, not the payment.
    await tx.payment.create({
      data: {
        consultationId: consultation.id,
        amount: doctor.consultationFee,
        currency: "INR",
        status: PaymentStatus.INITIATED,
        idempotencyKey: `pay_${consultation.id}`,
      },
    });

    return { consultation, expired };
  }

  async findById(id: string) {
    return prisma.consultation.findUnique({
      where: { id },
      include: detailInclude,
    });
  }

  async findByBookingReference(bookingReference: string) {
    return prisma.consultation.findUnique({
      where: { bookingReference },
      include: detailInclude,
    });
  }

  async findDoctorIdByUserId(userId: string): Promise<string | null> {
    const doctor = await prisma.doctor.findUnique({
      where: { userId },
      select: { id: true },
    });
    return doctor?.id ?? null;
  }

  async findBookingsByPatient(
    patientId: string,
    skip: number,
    take: number,
    status?: ConsultationStatus,
  ) {
    const where: Prisma.ConsultationWhereInput = { patientId, status };

    const [items, total] = await Promise.all([
      prisma.consultation.findMany({
        where,
        skip,
        take,
        orderBy: [{ scheduledStartTime: "desc" }, { id: "asc" }],
        include: {
          doctor: {
            include: { user: { select: { email: true, profile: true } } },
          },
          slot: true,
          payment: true,
        },
      }),
      prisma.consultation.count({ where }),
    ]);

    return { items, total };
  }

  async findBookingsByDoctor(
    doctorId: string,
    skip: number,
    take: number,
    status?: ConsultationStatus,
  ) {
    const where: Prisma.ConsultationWhereInput = { doctorId, status };

    const [items, total] = await Promise.all([
      prisma.consultation.findMany({
        where,
        skip,
        take,
        orderBy: [{ scheduledStartTime: "asc" }, { id: "asc" }],
        include: {
          patient: { select: { id: true, email: true, profile: true } },
          slot: true,
          payment: true,
        },
      }),
      prisma.consultation.count({ where }),
    ]);

    return { items, total };
  }
}

export const bookingsRepository = new BookingsRepository();
