/**
 * What each job does. A handler throws to have the job retried with backoff;
 * it throws `PermanentJobError` when retrying cannot help (a bad payload, a
 * rejected recipient), and the job goes straight to the dead-letter queue.
 */
import { ZodError, type z } from "zod";
import { AppError } from "../../shared/errors/app-error.js";
import {
  renderEmail,
  type EmailTemplateName,
} from "../../templates/email/index.js";
import { EmailRejectedError, type Mailer } from "../email/mailer.js";
import type { SmsSender } from "../sms/sms-sender.js";
import { JOB_PAYLOADS, type JobName } from "./definitions.js";

export class PermanentJobError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PermanentJobError";
  }
}

export interface JobHandlerDeps {
  mailer: Mailer;
  sms: SmsSender;
  runBookingMaintenance: () => Promise<unknown>;
  cleanupExpiredUploads: () => Promise<unknown>;
  cleanupStaleTokens: () => Promise<unknown>;
  generateSlots: () => Promise<unknown>;
  closeVideoRoom: (consultationId: string) => Promise<unknown>;
  submitRefund: (refundId: string) => Promise<unknown>;
  issueInvoice: (paymentId: string) => Promise<unknown>;
  sweepPayments: () => Promise<unknown>;
  dispatchNotification: (
    event: z.output<(typeof JOB_PAYLOADS)["notifications.dispatch"]>,
  ) => Promise<unknown>;
  sweepNotifications: () => Promise<unknown>;
}

export type JobHandler = (payload: unknown) => Promise<unknown>;
export type JobHandlers = Record<JobName, JobHandler>;

function parsePayload<N extends JobName>(
  name: N,
  payload: unknown,
): z.output<(typeof JOB_PAYLOADS)[N]> {
  const parsed = JOB_PAYLOADS[name].safeParse(payload);
  if (!parsed.success) {
    throw new PermanentJobError(
      `Invalid ${name} payload: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"} ${i.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data as z.output<(typeof JOB_PAYLOADS)[N]>;
}

/** 4xx application errors (bad number, rate limit) will not fix themselves. */
function isPermanent(err: unknown): boolean {
  return (
    err instanceof ZodError ||
    (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500)
  );
}

async function permanentOn4xx<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isPermanent(err)) {
      throw new PermanentJobError(
        err instanceof Error ? err.message : String(err),
        { cause: err },
      );
    }
    throw err;
  }
}

export function createJobHandlers(deps: JobHandlerDeps): JobHandlers {
  return {
    "email.send": async (payload) => {
      const job = parsePayload("email.send", payload);
      const rendered = await permanentOn4xx(async () =>
        renderEmail(job.template as EmailTemplateName, job.vars as never),
      );
      // A refused message goes to the dead-letter queue; anything else
      // (an outage, a rate limit, a bad key) is retried.
      try {
        return await deps.mailer.send({ to: job.to, ...rendered });
      } catch (err) {
        if (err instanceof EmailRejectedError) {
          throw new PermanentJobError(err.message, { cause: err });
        }
        throw err;
      }
    },
    "sms.send": async (payload) => {
      const job = parsePayload("sms.send", payload);
      return permanentOn4xx(() => deps.sms.send(job));
    },
    "bookings.maintenance": async (payload) => {
      parsePayload("bookings.maintenance", payload);
      return deps.runBookingMaintenance();
    },
    "files.cleanup": async (payload) => {
      parsePayload("files.cleanup", payload);
      return deps.cleanupExpiredUploads();
    },
    "auth.tokens.cleanup": async (payload) => {
      parsePayload("auth.tokens.cleanup", payload);
      return deps.cleanupStaleTokens();
    },
    "availability.generate": async (payload) => {
      parsePayload("availability.generate", payload);
      return deps.generateSlots();
    },
    "video.room.close": async (payload) => {
      const job = parsePayload("video.room.close", payload);
      return deps.closeVideoRoom(job.consultationId);
    },
    "payments.refund": async (payload) => {
      const job = parsePayload("payments.refund", payload);
      return deps.submitRefund(job.refundId);
    },
    "payments.invoice": async (payload) => {
      const job = parsePayload("payments.invoice", payload);
      await deps.issueInvoice(job.paymentId);
    },
    "payments.sweep": async (payload) => {
      parsePayload("payments.sweep", payload);
      return deps.sweepPayments();
    },
    "notifications.dispatch": async (payload) => {
      const event = parsePayload("notifications.dispatch", payload);
      return permanentOn4xx(() => deps.dispatchNotification(event));
    },
    "notifications.sweep": async (payload) => {
      parsePayload("notifications.sweep", payload);
      return deps.sweepNotifications();
    },
  };
}
