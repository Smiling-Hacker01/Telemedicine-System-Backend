/**
 * What a notification is about (Phase 13). An event names the record it
 * concerns, never its content: the worker reads the record when it runs, so
 * a message always describes the booking as it is then, and an event that no
 * longer applies (a reminder for a booking that was cancelled or moved) is
 * dropped.
 */
import { z } from "zod";

const id = z.string().uuid();
const instant = z.string().datetime({ offset: true });

export const REMINDER_LEADS = { "24h": 24 * 3600_000, "1h": 3600_000 } as const;
export type ReminderLead = keyof typeof REMINDER_LEADS;

export const notificationEventSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("booking.confirmed"), consultationId: id })
    .strict(),
  z
    .object({
      kind: z.literal("booking.cancelled"),
      consultationId: id,
      /** False when the booking was never paid: the doctor never heard of it. */
      notifyDoctor: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("booking.rescheduled"),
      consultationId: id,
      startsAt: instant,
    })
    .strict(),
  z.object({ kind: z.literal("payment.receipt"), paymentId: id }).strict(),
  z
    .object({
      kind: z.literal("consultation.reminder"),
      consultationId: id,
      /** The start this reminder was planned for; a moved booking drops it. */
      startsAt: instant,
      lead: z.enum(["24h", "1h"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("verification.decided"),
      doctorId: id,
      outcome: z.enum(["APPROVED", "REJECTED", "REVOKED"]),
      /** The request id, or for a revocation a time stamp: one per decision. */
      ref: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    })
    .strict(),
  z
    .object({
      kind: z.literal("password.changed"),
      userId: id,
      /** One per change: the session version, or the reset token's id. */
      ref: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    })
    .strict(),
]);

export type NotificationEvent = z.infer<typeof notificationEventSchema>;

/** One job per event: the same event queued twice is the same job. */
export function notificationJobId(e: NotificationEvent): string {
  switch (e.kind) {
    case "booking.confirmed":
    case "booking.cancelled":
      return `notify.${e.kind}.${e.consultationId}`;
    case "booking.rescheduled":
      return `notify.${e.kind}.${e.consultationId}.${Date.parse(e.startsAt)}`;
    case "payment.receipt":
      return `notify.${e.kind}.${e.paymentId}`;
    case "consultation.reminder":
      return reminderJobId(e.consultationId, new Date(e.startsAt), e.lead);
    case "verification.decided":
      return `notify.${e.kind}.${e.ref}.${e.outcome}`;
    case "password.changed":
      return `notify.${e.kind}.${e.userId}.${e.ref}`;
  }
}

export function reminderJobId(
  consultationId: string,
  startsAt: Date,
  lead: ReminderLead,
): string {
  return `notify.reminder.${consultationId}.${startsAt.getTime()}.${lead}`;
}
