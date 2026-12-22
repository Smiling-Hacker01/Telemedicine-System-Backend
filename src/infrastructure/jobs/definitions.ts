/**
 * Background jobs (Phase 8): their names and the payload each one accepts.
 *
 * A payload is checked when it is enqueued and again when it runs, because
 * jobs can outlive a deploy. Payloads hold only what the handler needs to
 * find its data: an address and a template, never a document or a token
 * that is not needed after sending.
 */
import { z } from "zod";
import { EMAIL_TEMPLATE_NAMES } from "../../templates/email/index.js";
import { notificationEventSchema } from "../../shared/notifications/events.js";

export const JOB_PAYLOADS = {
  "email.send": z
    .object({
      to: z.string().email(),
      template: z.enum(
        EMAIL_TEMPLATE_NAMES as [
          (typeof EMAIL_TEMPLATE_NAMES)[number],
          ...(typeof EMAIL_TEMPLATE_NAMES)[number][],
        ],
      ),
      /** Checked against the template's own schema when rendered. */
      vars: z.record(z.string(), z.unknown()),
    })
    .strict(),
  "sms.send": z
    .object({
      to: z.string().min(1).max(32),
      body: z.string().min(1).max(1530),
    })
    .strict(),
  "bookings.maintenance": z.object({}).strict(),
  "files.cleanup": z.object({}).strict(),
  "auth.tokens.cleanup": z.object({}).strict(),
  "availability.generate": z.object({}).strict(),
  /** Sends a recorded refund to the payment provider (Phase 12). */
  "payments.refund": z.object({ refundId: z.string().uuid() }).strict(),
  /** Makes the invoice of a successful payment. */
  "payments.invoice": z.object({ paymentId: z.string().uuid() }).strict(),
  /** Finishes refunds and invoices whose own job was lost. */
  "payments.sweep": z.object({}).strict(),
  /** Writes an in-app notification and sends its email or SMS (Phase 13). */
  "notifications.dispatch": notificationEventSchema,
  /** Plans reminders whose job was lost and deletes old notifications. */
  "notifications.sweep": z.object({}).strict(),
  /** Ends the call of a consultation that is over (Phase 11). */
  "video.room.close": z.object({ consultationId: z.string().uuid() }).strict(),
} as const;

export type JobName = keyof typeof JOB_PAYLOADS;
export type JobPayload<N extends JobName> = z.input<(typeof JOB_PAYLOADS)[N]>;
export const JOB_NAMES = Object.keys(JOB_PAYLOADS) as JobName[];

export function isJobName(name: string): name is JobName {
  return Object.hasOwn(JOB_PAYLOADS, name);
}

/**
 * The queue every job goes through. A job that used up its attempts, or
 * failed permanently, stays in the queue's failed set (the dead letters) for
 * `DEAD_LETTER_RETENTION_SEC`, where it can be inspected and retried.
 */
export const JOB_QUEUE = "amrutam-jobs";
export const DEAD_LETTER_RETENTION_SEC = 7 * 24 * 3600;
export const COMPLETED_RETENTION_SEC = 3600;
/** First retry after 5 s, then 10 s, 20 s, ... */
export const RETRY_BASE_DELAY_MS = 5000;

/** Recurring jobs the worker keeps scheduled. */
export const FILES_CLEANUP_INTERVAL_SEC = 300;
/** Deletes emailed tokens (verification, reset) a day after they lapse. */
export const TOKENS_CLEANUP_INTERVAL_SEC = 3600;
/** Picks up refunds and invoices whose job was lost. */
export const PAYMENTS_SWEEP_INTERVAL_SEC = 300;
/** Re-plans lost reminders and receipts; deletes notifications past retention. */
export const NOTIFICATIONS_SWEEP_INTERVAL_SEC = 600;
/** Turns schedule templates into slots; 14 days ahead, so a lost run is harmless. */
export const SLOT_GENERATION_INTERVAL_SEC = 24 * 3600;

/**
 * A job id names a unit of work so it is queued once (for example
 * `verify-email.<userId>.<tokenId>`). BullMQ reserves `:` in ids.
 */
export const JOB_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;
