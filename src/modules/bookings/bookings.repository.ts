import { randomUUID } from "crypto";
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
  DoctorUnavailableError,
  NotFoundError,
  RescheduleNotAllowedError,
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
  BookingMovedError,
  consultationLifecycle,
  type CancelOutcome,
} from "../consultations/consultation-lifecycle.service.js";
import {
  consultationViewInclude,
  type ConsultationView,
} from "../consultations/consultations.dto.js";
import { canReschedule } from "../consultations/state-machine.js";
import { BOOKING_REFERENCE_PREFIX } from "./bookings.schemas.js";
import { sealNote } from "../consultations/notes-crypto.js";

export interface BookingTxParams {
  patientId: string;
  slotId: string;
  consultationType: ConsultationType;
  notes?: string;
}

export type BookedConsultation = ConsultationView;

export interface BookingResult {
  consultation: BookedConsultation;
  /** An unpaid booking whose hold had expired and was cancelled to make room. */
  expired: CancelOutcome | null;
}

export interface RescheduleParams {
  consultationId: string;
  newSlotId: string;
  now: Date;
}

export interface RescheduleResult {
  from: { slotId: string; startTime: Date };
  to: { slotId: string; startTime: Date };
  rescheduleCount: number;
  /** An unpaid booking of the new slot that had lapsed and was cancelled. */
  expired: CancelOutcome | null;
}

/** `DVT-YYYYMMDD-XXXXXXXX`, 8 Crockford base32 characters from a CSPRNG (QA-46). */
export function generateBookingReference(now = new Date()): string {
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  return `${BOOKING_REFERENCE_PREFIX}-${date}-${randomCrockford(8)}`;
}

interface LockedSlot {
  id: string;
  doctorId: string;
  startTime: Date;
  endTime: Date;
  status: SlotStatus;
  heldUntil: Date | null;
  closeOnRelease: boolean;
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
    const slot = (await this.lockSlots(tx, [params.slotId])).get(params.slotId);
    if (!slot) throw new NotFoundError("AvailabilitySlot", params.slotId);

    // 2-4. Check that it can be booked, and claim it.
    const { doctor, expired } = await this.claimSlot(tx, slot, now);

    // 5. Create the booking and its payment in one statement, so the reply
    // carries the payment too. One payment per consultation, so its id makes a
    // stable key; the client's Idempotency-Key is scoped to the HTTP request,
    // not the payment.
    const bookingReference = this.referenceGenerator(now);
    const consultationId = randomUUID();
    const consultation = await tx.consultation.create({
      data: {
        id: consultationId,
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
        // The page in the web app that joins the call or chat (Phase 11).
        meetingLink: `${env.APP_PUBLIC_URL}/consultations/${consultationId}`,
        // QA-39: encrypted at rest.
        notes: sealNote(params.notes),
        payment: {
          create: {
            amount: doctor.consultationFee,
            currency: "INR",
            status: PaymentStatus.INITIATED,
            idempotencyKey: `pay_${consultationId}`,
          },
        },
      },
      include: consultationViewInclude,
    });

    return { consultation, expired };
  }

  /** Locks slot rows in id order, so two callers with the same pair can't deadlock. */
  private async lockSlots(
    tx: Prisma.TransactionClient,
    ids: string[],
  ): Promise<Map<string, LockedSlot>> {
    const rows = await tx.$queryRaw<LockedSlot[]>`
      SELECT id, "doctorId", "startTime", "endTime", status::text,
             "heldUntil", "closeOnRelease"
      FROM availability_slots
      WHERE id = ANY(${ids}::uuid[])
      ORDER BY id
      FOR UPDATE`;
    return new Map(rows.map((r) => [r.id, r]));
  }

  /**
   * Checks that a locked slot can take a booking now and marks it BOOKED.
   * Used for new bookings and for moving one (Phase 10).
   */
  private async claimSlot(
    tx: Prisma.TransactionClient,
    slot: LockedSlot,
    now: Date,
  ) {
    // Only verified (QA-15), active doctors take bookings.
    const doctor = await tx.doctor.findUnique({
      where: { id: slot.doctorId },
      select: {
        id: true,
        consultationFee: true,
        isVerified: true,
        user: { select: { isActive: true } },
      },
    });
    if (!doctor) throw new NotFoundError("Doctor", slot.doctorId);
    if (!doctor.user.isActive) throw new DoctorUnavailableError();
    if (!doctor.isVerified) throw new DoctorNotVerifiedError();

    // Slot state and time.
    if (slot.status === SlotStatus.CANCELLED) throw new SlotUnavailableError();
    if (slot.startTime.getTime() <= now.getTime()) {
      throw new ValidationError("Cannot book a slot in the past");
    }

    // The active booking (if any) decides availability, not the slot flag.
    let expired: CancelOutcome | null = null;
    const active = await tx.consultation.findUnique({
      where: { activeSlotId: slot.id },
      select: { id: true },
    });
    if (active) {
      // Booked, but no longer in the doctor's schedule: it closes when the
      // lapsed booking is expired (by the maintenance job), not re-books.
      if (slot.closeOnRelease) throw new SlotUnavailableError();
      // An unpaid booking past its payment hold gives the slot up (QA-20).
      expired = await consultationLifecycle.expireLocked(tx, active.id, now);
      if (!expired) throw new SlotUnavailableError();
    } else if (
      slot.status === SlotStatus.HELD &&
      (slot.heldUntil === null || slot.heldUntil.getTime() > now.getTime())
    ) {
      throw new SlotUnavailableError();
    }

    await tx.availabilitySlot.update({
      where: { id: slot.id },
      data: { status: SlotStatus.BOOKED, heldUntil: null },
    });
    return { doctor, expired };
  }

  /**
   * Moves a confirmed booking to another slot of the same doctor (Phase 10,
   * decision D10) in one transaction: both slots are locked in id order, the
   * new one is claimed exactly as a new booking claims it, the old one is
   * given back, and the payment stays with the booking.
   */
  async rescheduleAtomic(params: RescheduleParams): Promise<RescheduleResult> {
    try {
      return await withTransactionRetry(
        () =>
          prisma.$transaction((tx) => this.rescheduleInTx(tx, params), {
            isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
            ...TX_LIMITS,
          }),
        {
          attempts: 4,
          retryIf: (err) => err instanceof BookingMovedError,
          onExhausted: (err) =>
            isTransientDatabaseError(err)
              ? err
              : new ConcurrencyConflictError(
                  "The booking changed while it was being rescheduled. Please retry.",
                ),
        },
      );
    } catch (err) {
      // Defence in depth, as for a new booking.
      if (isUniqueViolation(err, "activeSlotId")) {
        throw new SlotUnavailableError();
      }
      throw err;
    }
  }

  private async rescheduleInTx(
    tx: Prisma.TransactionClient,
    { consultationId, newSlotId, now }: RescheduleParams,
  ): Promise<RescheduleResult> {
    const { slotId: oldSlotId } = await tx.consultation.findUniqueOrThrow({
      where: { id: consultationId },
      select: { slotId: true },
    });
    const slots = await this.lockSlots(tx, [oldSlotId, newSlotId]);
    const c = await consultationLifecycle.lockConsultation(tx, consultationId);
    if (!c) throw new NotFoundError("Consultation", consultationId);
    if (c.slotId !== oldSlotId) throw new BookingMovedError();

    // The state first: a finished booking says so, whatever slot was sent.
    const check = canReschedule(c, now);
    if (!check.ok) {
      throw new RescheduleNotAllowedError(check.code, check.reason);
    }
    if (newSlotId === oldSlotId) {
      throw new RescheduleNotAllowedError(
        "SAME_SLOT",
        "The booking is already in this slot",
      );
    }
    const target = slots.get(newSlotId);
    if (!target) throw new NotFoundError("AvailabilitySlot", newSlotId);
    if (target.doctorId !== c.doctorId) {
      throw new RescheduleNotAllowedError(
        "DIFFERENT_DOCTOR",
        "A booking can only be moved to another slot of the same doctor",
      );
    }

    const { expired } = await this.claimSlot(tx, target, now);
    const moved = await tx.consultation.update({
      where: { id: c.id },
      data: {
        slotId: target.id,
        activeSlotId: target.id,
        scheduledStartTime: target.startTime,
        scheduledEndTime: target.endTime,
        rescheduleCount: { increment: 1 },
      },
      select: { rescheduleCount: true },
    });
    await consultationLifecycle.releaseSlot(tx, c.slot, now);

    return {
      from: { slotId: oldSlotId, startTime: c.scheduledStartTime },
      to: { slotId: target.id, startTime: target.startTime },
      rescheduleCount: moved.rescheduleCount,
      expired,
    };
  }

  async findById(id: string) {
    return prisma.consultation.findUnique({
      where: { id },
      include: consultationViewInclude,
    });
  }

  async findByIdOrThrow(id: string) {
    return prisma.consultation.findUniqueOrThrow({
      where: { id },
      include: consultationViewInclude,
    });
  }

  async findByBookingReference(bookingReference: string) {
    return prisma.consultation.findUnique({
      where: { bookingReference },
      include: consultationViewInclude,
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
        include: consultationViewInclude,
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
        include: consultationViewInclude,
      }),
      prisma.consultation.count({ where }),
    ]);

    return { items, total };
  }
}

export const bookingsRepository = new BookingsRepository();
