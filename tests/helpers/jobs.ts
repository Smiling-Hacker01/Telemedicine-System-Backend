import {
  JOB_PAYLOADS,
  type JobName,
  type JobPayload,
} from "../../src/infrastructure/jobs/definitions.js";
import {
  peekJobQueue,
  type EnqueueOptions,
  type JobQueue,
} from "../../src/infrastructure/jobs/job-queue.js";

export interface RecordedJob {
  id: string;
  name: JobName;
  payload: unknown;
  delayMs?: number;
}

/**
 * A job queue that validates and records jobs instead of running them, so
 * tests can read the emails the API asked for (and the links in them)
 * without Redis or SMTP. Like BullMQ, a repeated jobId is ignored.
 */
export class RecordingJobQueue implements JobQueue {
  readonly jobs: RecordedJob[] = [];
  private counter = 0;

  async enqueue<N extends JobName>(
    name: N,
    payload: JobPayload<N>,
    opts: EnqueueOptions = {},
  ): Promise<{ id: string }> {
    const data = JOB_PAYLOADS[name].parse(payload);
    const id = opts.jobId ?? `recorded-${++this.counter}`;
    if (!this.jobs.some((j) => j.id === id)) {
      this.jobs.push({ id, name, payload: data, delayMs: opts.delayMs });
    }
    return { id };
  }

  /** Like a delayed BullMQ job that had not started yet. */
  async remove(jobId: string): Promise<boolean> {
    const at = this.jobs.findIndex((j) => j.id === jobId);
    if (at < 0) return false;
    this.jobs.splice(at, 1);
    return true;
  }

  async close(): Promise<void> {}
}

export interface RecordedEmail {
  to: string;
  template: string;
  vars: Record<string, unknown>;
}

/** Every email recorded so far, optionally only those to one address. */
export function recordedEmails(to?: string): RecordedEmail[] {
  const queue = peekJobQueue();
  if (!(queue instanceof RecordingJobQueue)) {
    throw new Error(
      "recordedEmails() needs the RecordingJobQueue (buildTestApp)",
    );
  }
  return queue.jobs
    .filter((j) => j.name === "email.send")
    .map((j) => j.payload as RecordedEmail)
    .filter((e) => to === undefined || e.to === to.toLowerCase());
}

/** The token in the newest `template` email to `to` (from its link). */
export function lastEmailedToken(to: string, template: string): string {
  const email = recordedEmails(to)
    .filter((e) => e.template === template)
    .at(-1);
  if (!email) throw new Error(`No ${template} email to ${to}`);
  const url = Object.values(email.vars).find(
    (v): v is string => typeof v === "string" && v.includes("token="),
  );
  if (!url) throw new Error(`The ${template} email has no token link`);
  return new URL(url).searchParams.get("token")!;
}
