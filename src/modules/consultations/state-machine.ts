import { ConsultationStatus, UserRole } from "@prisma/client";

/**
 * Consultation lifecycle rules, in one pure module (no I/O).
 *
 *   PENDING_PAYMENT --(payment webhook)--> SCHEDULED
 *   PENDING_PAYMENT --(admin override + reason)--> SCHEDULED
 *   SCHEDULED --> IN_PROGRESS --> COMPLETED
 *   SCHEDULED --> NO_SHOW
 *   PENDING_PAYMENT | SCHEDULED | IN_PROGRESS --> CANCELLED (see canCancel)
 *
 * COMPLETED, CANCELLED and NO_SHOW are terminal.
 */

const S = ConsultationStatus;

export type Actor = UserRole | "SYSTEM";

export const TERMINAL_STATUSES: ReadonlySet<ConsultationStatus> = new Set([
  S.COMPLETED,
  S.CANCELLED,
  S.NO_SHOW,
]);

/** Statuses each actor may cancel from. */
const CANCELLABLE_BY: Record<Actor, ReadonlySet<ConsultationStatus>> = {
  PATIENT: new Set([S.PENDING_PAYMENT, S.SCHEDULED]),
  DOCTOR: new Set([S.PENDING_PAYMENT, S.SCHEDULED, S.IN_PROGRESS]),
  ADMIN: new Set([S.PENDING_PAYMENT, S.SCHEDULED, S.IN_PROGRESS]),
  // The system only cancels unpaid bookings whose payment hold expired.
  SYSTEM: new Set([S.PENDING_PAYMENT]),
};

/** Non-cancel transitions a doctor or admin may make by hand. */
const MANUAL_TRANSITIONS: Partial<
  Record<ConsultationStatus, ReadonlySet<ConsultationStatus>>
> = {
  [S.SCHEDULED]: new Set([S.IN_PROGRESS, S.NO_SHOW]),
  [S.IN_PROGRESS]: new Set([S.COMPLETED]),
};

export type TransitionResult = { ok: true } | { ok: false; reason: string };

export function canCancel(
  status: ConsultationStatus,
  actor: Actor,
): TransitionResult {
  if (CANCELLABLE_BY[actor].has(status)) return { ok: true };
  if (TERMINAL_STATUSES.has(status)) {
    return {
      ok: false,
      reason: `A consultation that is ${status} cannot be cancelled`,
    };
  }
  return {
    ok: false,
    reason: `A ${actor.toLowerCase()} cannot cancel a consultation that is ${status}`,
  };
}

/**
 * Checks a manual status change (PATCH /consultations/:id/status) by a
 * doctor or admin. Cancellation goes through `canCancel`.
 */
export function canTransition(
  from: ConsultationStatus,
  to: ConsultationStatus,
  actor: Actor,
  opts: { overrideReason?: string } = {},
): TransitionResult {
  if (to === S.CANCELLED) return canCancel(from, actor);

  if (from === S.PENDING_PAYMENT && to === S.SCHEDULED) {
    // Normally only the payment webhook does this (QA-18). An admin may
    // override with a recorded reason (decision D3).
    if (actor === UserRole.ADMIN && opts.overrideReason) return { ok: true };
    return {
      ok: false,
      reason:
        actor === UserRole.ADMIN
          ? "Confirming an unpaid booking needs an overrideReason"
          : "An unpaid booking is confirmed by its payment, not by hand",
    };
  }

  if (actor !== UserRole.DOCTOR && actor !== UserRole.ADMIN) {
    return { ok: false, reason: "Only the doctor or an admin can do this" };
  }

  if (MANUAL_TRANSITIONS[from]?.has(to)) return { ok: true };
  return {
    ok: false,
    reason: `Invalid consultation state transition from '${from}' to '${to}'`,
  };
}

/** Decision D10: until when, and how often, a patient may move a booking. */
export const RESCHEDULE_MIN_NOTICE_MS = 2 * 60 * 60 * 1000;
export const MAX_RESCHEDULES = 2;

/**
 * May this booking be moved to another slot now? Only a confirmed one: an
 * unpaid booking can simply be cancelled and booked again.
 */
export function canReschedule(
  c: {
    status: ConsultationStatus;
    scheduledStartTime: Date;
    rescheduleCount: number;
  },
  now: Date,
):
  | { ok: true }
  | {
      ok: false;
      code: "NOT_SCHEDULED" | "TOO_LATE" | "LIMIT_REACHED";
      reason: string;
    } {
  if (c.status !== S.SCHEDULED) {
    return {
      ok: false,
      code: "NOT_SCHEDULED",
      reason: `Only a confirmed booking can be rescheduled; this one is ${c.status}`,
    };
  }
  if (c.rescheduleCount >= MAX_RESCHEDULES) {
    return {
      ok: false,
      code: "LIMIT_REACHED",
      reason: `A booking can be rescheduled at most ${MAX_RESCHEDULES} times`,
    };
  }
  if (
    c.scheduledStartTime.getTime() - now.getTime() <
    RESCHEDULE_MIN_NOTICE_MS
  ) {
    return {
      ok: false,
      code: "TOO_LATE",
      reason: "A booking can be rescheduled until 2 hours before it starts",
    };
  }
  return { ok: true };
}

/** A booking is active (holds its slot) until it is cancelled. */
export function holdsSlot(status: ConsultationStatus): boolean {
  return status !== S.CANCELLED;
}

/** How long after completion the doctor may still amend clinical notes (D7). */
export const CLINICAL_NOTES_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Decision D7: clinical notes are written while the consultation is
 * IN_PROGRESS, and may be amended for 24 hours after it is COMPLETED. Every
 * other state (not started, cancelled, no-show) is locked.
 */
export function canEditClinicalNotes(
  status: ConsultationStatus,
  actualEndTime: Date | null,
  now: Date = new Date(),
): TransitionResult {
  if (status === S.IN_PROGRESS) return { ok: true };
  if (status === S.COMPLETED) {
    if (
      actualEndTime &&
      now.getTime() - actualEndTime.getTime() <= CLINICAL_NOTES_EDIT_WINDOW_MS
    ) {
      return { ok: true };
    }
    return {
      ok: false,
      reason:
        "Clinical notes can only be amended within 24 hours of completing the consultation",
    };
  }
  return {
    ok: false,
    reason: `Clinical notes cannot be written while the consultation is ${status}`,
  };
}
