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

/** A booking is active (holds its slot) until it is cancelled. */
export function holdsSlot(status: ConsultationStatus): boolean {
  return status !== S.CANCELLED;
}
