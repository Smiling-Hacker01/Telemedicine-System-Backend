/**
 * The one shape a consultation (booking) takes in any response (QA-23).
 *
 * The parties to a consultation (its patient, its doctor) and administrators
 * see it. The prescription itself is never embedded: `hasPrescription` says
 * whether one exists, and the prescription endpoint serves it with its own
 * checks and audit. The other party appears as a summary: the doctor's
 * public card, or the patient's name; no email, phone or other contact data.
 */
import { z } from "zod";
import {
  ConsultationStatus,
  ConsultationType,
  PaymentStatus,
  Prisma,
  type AvailabilitySlot,
  type Consultation,
  type Payment,
} from "@prisma/client";
import { dateTime, decimalString } from "../../shared/http/response-schemas.js";
import {
  publicDoctorSchema,
  publicDoctorUserSelect,
  toPublicDoctor,
  type DoctorWithUser,
} from "../doctors/doctors.dto.js";
import { slotSchema } from "../availability/availability.dto.js";
import { openNote } from "./notes-crypto.js";

export const patientSummarySchema = z.object({
  id: z.string(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
});

export const paymentSummarySchema = z.object({
  id: z.string(),
  status: z.nativeEnum(PaymentStatus),
  amount: decimalString,
  currency: z.string(),
  transactionId: z.string().nullable(),
  updatedAt: dateTime,
});

export const consultationSchema = z.object({
  id: z.string(),
  bookingReference: z.string(),
  status: z.nativeEnum(ConsultationStatus),
  consultationType: z.nativeEnum(ConsultationType),
  patientId: z.string(),
  doctorId: z.string(),
  slotId: z.string(),
  scheduledStartTime: dateTime,
  scheduledEndTime: dateTime,
  /** At most 2 (POST /bookings/:id/reschedule). */
  rescheduleCount: z.number().int(),
  actualStartTime: dateTime.nullable(),
  actualEndTime: dateTime.nullable(),
  paymentDueAt: dateTime.nullable(),
  meetingLink: z.string().nullable(),
  cancellationReason: z.string().nullable(),
  cancelledBy: z.string().nullable(),
  /** The patient's reason for the visit (decrypted). */
  notes: z.string().nullable(),
  /** The doctor's clinical notes (decrypted). */
  clinicalNotes: z.string().nullable(),
  clinicalNotesUpdatedAt: dateTime.nullable(),
  hasPrescription: z.boolean(),
  /** The patient sent the pre-visit form (GET /consultations/:id/intake). */
  hasIntake: z.boolean(),
  createdAt: dateTime,
  updatedAt: dateTime,
  doctor: publicDoctorSchema.optional(),
  patient: patientSummarySchema.optional(),
  slot: slotSchema.optional(),
  payment: paymentSummarySchema.nullable().optional(),
});

/** For overviews (the admin dashboard): no notes at all. */
export const consultationSummarySchema = consultationSchema.omit({
  notes: true,
  clinicalNotes: true,
});

export type ConsultationDto = z.output<typeof consultationSchema>;

/** Loads everything `toConsultationDto` can show, and nothing it cannot. */
export const consultationViewInclude = {
  doctor: { include: { user: publicDoctorUserSelect } },
  patient: {
    select: {
      id: true,
      profile: { select: { firstName: true, lastName: true } },
    },
  },
  slot: true,
  payment: true,
  prescriptions: { select: { id: true }, take: 1 },
  intake: { select: { id: true } },
} satisfies Prisma.ConsultationInclude;

export type ConsultationView = Prisma.ConsultationGetPayload<{
  include: typeof consultationViewInclude;
}>;

/** A consultation with whichever of the view relations were loaded. */
export type ConsultationLike = Consultation & {
  doctor?: DoctorWithUser;
  patient?: {
    id: string;
    profile: { firstName: string; lastName: string } | null;
  };
  slot?: AvailabilitySlot;
  payment?: Payment | null;
  prescriptions?: Array<{ id: string }>;
  intake?: { id: string } | null;
};

export function toConsultationDto(
  c: ConsultationLike,
  opts: { includeNotes?: boolean } = {},
): ConsultationDto {
  const includeNotes = opts.includeNotes ?? true;
  return {
    id: c.id,
    bookingReference: c.bookingReference,
    status: c.status,
    consultationType: c.consultationType,
    patientId: c.patientId,
    doctorId: c.doctorId,
    slotId: c.slotId,
    scheduledStartTime: c.scheduledStartTime,
    scheduledEndTime: c.scheduledEndTime,
    rescheduleCount: c.rescheduleCount,
    actualStartTime: c.actualStartTime,
    actualEndTime: c.actualEndTime,
    paymentDueAt: c.paymentDueAt,
    meetingLink: c.meetingLink,
    cancellationReason: c.cancellationReason,
    cancelledBy: c.cancelledBy,
    notes: includeNotes
      ? openNote(c.notes, { consultationId: c.id, field: "notes" })
      : null,
    clinicalNotes: includeNotes
      ? openNote(c.clinicalNotes, {
          consultationId: c.id,
          field: "clinicalNotes",
        })
      : null,
    clinicalNotesUpdatedAt: c.clinicalNotesUpdatedAt,
    hasPrescription: Boolean(c.prescriptions?.length),
    hasIntake: Boolean(c.intake),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    ...(c.doctor ? { doctor: toPublicDoctor(c.doctor) } : {}),
    ...(c.patient
      ? {
          patient: {
            id: c.patient.id,
            firstName: c.patient.profile?.firstName ?? null,
            lastName: c.patient.profile?.lastName ?? null,
          },
        }
      : {}),
    ...(c.slot
      ? {
          slot: {
            id: c.slot.id,
            doctorId: c.slot.doctorId,
            startTime: c.slot.startTime,
            endTime: c.slot.endTime,
            status: c.slot.status,
          },
        }
      : {}),
    ...(c.payment !== undefined
      ? {
          payment: c.payment && {
            id: c.payment.id,
            status: c.payment.status,
            amount: c.payment.amount.toFixed(2),
            currency: c.payment.currency,
            transactionId: c.payment.transactionId,
            updatedAt: c.payment.updatedAt,
          },
        }
      : {}),
  };
}
