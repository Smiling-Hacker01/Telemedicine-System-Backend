/**
 * Running jobs (Phase 8): the BullMQ worker, its failure handling and the
 * recurring jobs it keeps scheduled. Started by `src/worker.ts`.
 */
import { Queue, UnrecoverableError, Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { logger } from "../../config/logger.js";
import {
  FILES_CLEANUP_INTERVAL_SEC,
  NOTIFICATIONS_SWEEP_INTERVAL_SEC,
  PAYMENTS_SWEEP_INTERVAL_SEC,
  SLOT_GENERATION_INTERVAL_SEC,
  TOKENS_CLEANUP_INTERVAL_SEC,
  JOB_QUEUE,
  isJobName,
} from "./definitions.js";
import { PermanentJobError, type JobHandlers } from "./handlers.js";

export interface DeadLetter {
  id: string | undefined;
  name: string;
  attemptsMade: number;
  error: Error;
}

export interface JobWorkerOptions {
  connection: Redis;
  prefix: string;
  handlers: JobHandlers;
  concurrency: number;
  queueName?: string;
  /** Called once per job that gave up (alerting). */
  onDeadLetter?: (dead: DeadLetter) => void;
}

/** True when the job will not be tried again. */
export function isFinalFailure(job: Job, err: Error): boolean {
  return (
    err instanceof UnrecoverableError ||
    err.name === "UnrecoverableError" ||
    job.attemptsMade >= (job.opts.attempts ?? 1)
  );
}

export function startJobWorker(opts: JobWorkerOptions): Worker {
  const worker = new Worker(
    opts.queueName ?? JOB_QUEUE,
    async (job) => {
      if (!isJobName(job.name)) {
        throw new UnrecoverableError(`Unknown job: ${job.name}`);
      }
      try {
        return await opts.handlers[job.name](job.data);
      } catch (err) {
        if (err instanceof PermanentJobError) {
          throw new UnrecoverableError(err.message);
        }
        throw err;
      }
    },
    {
      connection: opts.connection,
      prefix: opts.prefix,
      concurrency: opts.concurrency,
    },
  );

  worker.on("failed", (job, err) => {
    if (!job) return;
    // Job ids and names only: payloads hold addresses.
    const context = {
      jobId: job.id,
      job: job.name,
      attemptsMade: job.attemptsMade,
      error: err.message,
    };
    if (!isFinalFailure(job, err)) {
      logger.warn(context, "Job failed; it will be retried");
      return;
    }
    logger.error(context, "Job gave up and was moved to the dead letters");
    try {
      opts.onDeadLetter?.({
        id: job.id,
        name: job.name,
        attemptsMade: job.attemptsMade,
        error: err,
      });
    } catch (hookErr) {
      logger.error({ err: hookErr }, "Dead-letter hook failed");
    }
  });
  worker.on("error", (err) =>
    logger.error({ error: err.message }, "Job worker error"),
  );
  return worker;
}

export interface RecurringJobSettings {
  /** Seconds between booking maintenance runs; 0 turns it off. */
  bookingMaintenanceSec: number;
  filesCleanupSec?: number;
  tokensCleanupSec?: number;
  slotGenerationSec?: number;
  paymentsSweepSec?: number;
  notificationsSweepSec?: number;
}

/**
 * Keeps the recurring jobs scheduled. Idempotent: every worker calls it at
 * start-up and the schedule exists once in Redis.
 */
export async function scheduleRecurringJobs(
  queue: Queue,
  settings: RecurringJobSettings,
): Promise<void> {
  // A missed run is covered by the next one, so these are never retried.
  const once = { attempts: 1 };
  if (settings.bookingMaintenanceSec > 0) {
    await queue.upsertJobScheduler(
      "bookings.maintenance",
      { every: settings.bookingMaintenanceSec * 1000 },
      { name: "bookings.maintenance", data: {}, opts: once },
    );
  } else {
    await queue.removeJobScheduler("bookings.maintenance");
    logger.info("Booking maintenance disabled (interval 0)");
  }
  await queue.upsertJobScheduler(
    "files.cleanup",
    { every: (settings.filesCleanupSec ?? FILES_CLEANUP_INTERVAL_SEC) * 1000 },
    { name: "files.cleanup", data: {}, opts: once },
  );
  await queue.upsertJobScheduler(
    "auth.tokens.cleanup",
    {
      every: (settings.tokensCleanupSec ?? TOKENS_CLEANUP_INTERVAL_SEC) * 1000,
    },
    { name: "auth.tokens.cleanup", data: {}, opts: once },
  );
  await queue.upsertJobScheduler(
    "availability.generate",
    {
      every:
        (settings.slotGenerationSec ?? SLOT_GENERATION_INTERVAL_SEC) * 1000,
    },
    { name: "availability.generate", data: {}, opts: once },
  );
  await queue.upsertJobScheduler(
    "payments.sweep",
    {
      every: (settings.paymentsSweepSec ?? PAYMENTS_SWEEP_INTERVAL_SEC) * 1000,
    },
    { name: "payments.sweep", data: {}, opts: once },
  );
  await queue.upsertJobScheduler(
    "notifications.sweep",
    {
      every:
        (settings.notificationsSweepSec ?? NOTIFICATIONS_SWEEP_INTERVAL_SEC) *
        1000,
    },
    { name: "notifications.sweep", data: {}, opts: once },
  );
}
