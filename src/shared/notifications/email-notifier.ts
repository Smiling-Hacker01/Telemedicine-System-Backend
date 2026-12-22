/**
 * Sends transactional email through the job queue (Phase 9).
 *
 * The request that triggers an email never fails because the email could not
 * be queued: the action itself (a registration, a review) already happened
 * and is committed. A queueing failure is logged and reported, and every
 * email that matters can be asked for again (resend verification, forgot
 * password). The variables are checked against the template here, so a
 * programming error surfaces at once instead of as a dead-letter job.
 */
import { logger } from "../../config/logger.js";
import { getJobQueue } from "../../infrastructure/jobs/job-queue.js";
import { captureError } from "../../infrastructure/observability/sentry.js";
import {
  renderEmail,
  type EmailTemplateName,
  type EmailVars,
} from "../../templates/email/index.js";

export interface EmailNotification<T extends EmailTemplateName> {
  to: string;
  template: T;
  vars: EmailVars<T>;
  /** Queues this email once, e.g. `verify-email.<tokenId>` (no `:`). */
  jobId: string;
}

/** Returns true when the email was queued. Throws only on invalid variables. */
export async function sendEmailNotification<T extends EmailTemplateName>(
  email: EmailNotification<T>,
): Promise<boolean> {
  // Throws on a missing or invalid variable: that is a bug, not an outage.
  renderEmail(email.template, email.vars);
  try {
    await getJobQueue().enqueue(
      "email.send",
      {
        to: email.to,
        template: email.template,
        vars: email.vars as Record<string, unknown>,
      },
      { jobId: email.jobId },
    );
    return true;
  } catch (err) {
    // Template and job id only: the address and links stay out of logs.
    logger.error(
      { err, template: email.template, jobId: email.jobId },
      "Could not queue email",
    );
    captureError(err, { job: "email.send", jobId: email.jobId });
    return false;
  }
}
