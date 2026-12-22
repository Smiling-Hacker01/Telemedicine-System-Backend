/**
 * When the parties of a consultation may talk (Phase 11): join the call, open
 * the chat, send a message. From 10 minutes before the booked start until the
 * booked end, or for as long as the consultation is in progress. Pure: no I/O.
 */
import { ConsultationStatus } from "@prisma/client";
import { TERMINAL_STATUSES } from "./state-machine.js";

export const EARLY_JOIN_MS = 10 * 60_000;

export type NotOpenReason =
  "NOT_CONFIRMED" | "TOO_EARLY" | "TOO_LATE" | "ENDED" | "CHAT_ONLY";

export interface OpenWindowInput {
  status: ConsultationStatus;
  scheduledStartTime: Date;
  scheduledEndTime: Date;
}

export type OpenCheck =
  { ok: true } | { ok: false; reason: NotOpenReason; message: string };

export function canCommunicate(c: OpenWindowInput, now: Date): OpenCheck {
  if (TERMINAL_STATUSES.has(c.status)) {
    return {
      ok: false,
      reason: "ENDED",
      message: `This consultation is ${c.status}`,
    };
  }
  if (c.status === ConsultationStatus.IN_PROGRESS) return { ok: true };
  if (c.status === ConsultationStatus.PENDING_PAYMENT) {
    return {
      ok: false,
      reason: "NOT_CONFIRMED",
      message: "This booking is not confirmed yet: it has not been paid for",
    };
  }
  if (now.getTime() < c.scheduledStartTime.getTime() - EARLY_JOIN_MS) {
    return {
      ok: false,
      reason: "TOO_EARLY",
      message: "The consultation opens 10 minutes before its start time",
    };
  }
  if (now.getTime() >= c.scheduledEndTime.getTime()) {
    return {
      ok: false,
      reason: "TOO_LATE",
      message: "The booked time of this consultation has passed",
    };
  }
  return { ok: true };
}

/** Files may be shared from the moment a booking is confirmed until it ends. */
export function canShareFiles(status: ConsultationStatus): OpenCheck {
  if (
    status === ConsultationStatus.SCHEDULED ||
    status === ConsultationStatus.IN_PROGRESS
  ) {
    return { ok: true };
  }
  return status === ConsultationStatus.PENDING_PAYMENT
    ? {
        ok: false,
        reason: "NOT_CONFIRMED",
        message: "Files can be shared once the booking is paid for",
      }
    : {
        ok: false,
        reason: "ENDED",
        message: `This consultation is ${status}; files can no longer be shared`,
      };
}
