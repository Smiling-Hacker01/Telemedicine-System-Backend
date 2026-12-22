/**
 * Putting work on the job queue (Phase 8).
 *
 * The API enqueues; the worker process (`src/worker.ts`) runs the jobs. Tests
 * swap in `InlineJobQueue`, which runs a job at once with the same retry and
 * dead-letter rules, so a flow can be checked without a worker.
 */
import { Queue, type JobsOptions } from "bullmq";
import { Redis } from "ioredis";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import {
  COMPLETED_RETENTION_SEC,
  DEAD_LETTER_RETENTION_SEC,
  JOB_ID_PATTERN,
  JOB_PAYLOADS,
  JOB_QUEUE,
  RETRY_BASE_DELAY_MS,
  type JobName,
  type JobPayload,
} from "./definitions.js";
import { PermanentJobError, type JobHandlers } from "./handlers.js";

export interface EnqueueOptions {
  /** Queue this unit of work once: a second job with the same id is ignored. */
  jobId?: string;
  /** Run no sooner than this many milliseconds from now. */
  delayMs?: number;
}

export interface JobQueue {
  enqueue<N extends JobName>(
    name: N,
    payload: JobPayload<N>,
    opts?: EnqueueOptions,
  ): Promise<{ id: string }>;
  /**
   * Drops a job that has not started (a delayed reminder that no longer
   * applies). True when one was removed; a running or finished job stays.
   */
  remove(jobId: string): Promise<boolean>;
  close(): Promise<void>;
}

/** BullMQ keys live under the service's Redis namespace (QA-35). */
export function bullPrefix(keyPrefix = env.REDIS_KEY_PREFIX): string {
  return `${keyPrefix.replace(/:+$/, "")}:bull`;
}

/**
 * A dedicated connection: BullMQ needs one without ioredis' `keyPrefix`
 * (it prefixes keys itself), and a worker's blocking reads need
 * `maxRetriesPerRequest: null`.
 */
export function createBullConnection(
  role: "producer" | "worker",
  url = env.REDIS_URL,
): Redis {
  const connection = new Redis(url, {
    maxRetriesPerRequest: role === "worker" ? null : 3,
    enableReadyCheck: true,
  });
  connection.on("error", (err) =>
    logger.error({ error: err.message, role }, "Job queue Redis error"),
  );
  return connection;
}

export function defaultJobOptions(
  attempts = env.JOB_MAX_ATTEMPTS,
  retryBaseDelayMs = RETRY_BASE_DELAY_MS,
): JobsOptions {
  return {
    attempts,
    backoff: { type: "exponential", delay: retryBaseDelayMs },
    removeOnComplete: { age: COMPLETED_RETENTION_SEC, count: 10_000 },
    removeOnFail: { age: DEAD_LETTER_RETENTION_SEC, count: 50_000 },
  };
}

function validate<N extends JobName>(
  name: N,
  payload: JobPayload<N>,
  opts: EnqueueOptions,
) {
  if (opts.jobId !== undefined && !JOB_ID_PATTERN.test(opts.jobId)) {
    throw new Error(`Invalid job id for ${name}: ${opts.jobId}`);
  }
  if (
    opts.delayMs !== undefined &&
    (!Number.isInteger(opts.delayMs) || opts.delayMs < 0)
  ) {
    throw new Error(`Invalid delay for ${name}: ${opts.delayMs}`);
  }
  // A bad payload is a bug in the caller: fail now, not in the worker.
  return JOB_PAYLOADS[name].parse(payload);
}

export class BullMqJobQueue implements JobQueue {
  readonly queue: Queue;

  constructor(
    private readonly connection: Redis = createBullConnection("producer"),
    opts: {
      prefix?: string;
      queueName?: string;
      attempts?: number;
      retryBaseDelayMs?: number;
    } = {},
  ) {
    this.queue = new Queue(opts.queueName ?? JOB_QUEUE, {
      connection,
      prefix: opts.prefix ?? bullPrefix(),
      defaultJobOptions: defaultJobOptions(
        opts.attempts,
        opts.retryBaseDelayMs,
      ),
    });
  }

  async enqueue<N extends JobName>(
    name: N,
    payload: JobPayload<N>,
    opts: EnqueueOptions = {},
  ): Promise<{ id: string }> {
    const data = validate(name, payload, opts);
    const job = await this.queue.add(name, data, {
      jobId: opts.jobId,
      delay: opts.delayMs,
    });
    return { id: job.id! };
  }

  async remove(jobId: string): Promise<boolean> {
    const job = await this.queue.getJob(jobId);
    if (!job || !((await job.isDelayed()) || (await job.isWaiting())))
      return false;
    try {
      await job.remove();
      return true;
    } catch {
      // Picked up by a worker a moment ago: it checks the booking itself.
      return false;
    }
  }

  async close(): Promise<void> {
    await this.queue.close();
    await this.connection.quit().catch(() => this.connection.disconnect());
  }
}

export interface InlineJobRecord {
  id: string;
  name: JobName;
  payload: unknown;
  attempts: number;
  delayMs?: number;
  result?: unknown;
  error?: string;
}

/**
 * Runs each job when it is enqueued (tests only). Retries happen at once,
 * without the backoff delay; a job that never succeeds lands in
 * `deadLetters` and `enqueue` still resolves, as it would with BullMQ.
 */
export class InlineJobQueue implements JobQueue {
  readonly completed: InlineJobRecord[] = [];
  readonly deadLetters: InlineJobRecord[] = [];
  private readonly seen = new Set<string>();
  private counter = 0;

  constructor(
    private readonly handlers: JobHandlers,
    private readonly maxAttempts = 3,
  ) {}

  async enqueue<N extends JobName>(
    name: N,
    payload: JobPayload<N>,
    opts: EnqueueOptions = {},
  ): Promise<{ id: string }> {
    const data = validate(name, payload, opts);
    const id = opts.jobId ?? `inline-${++this.counter}`;
    if (this.seen.has(id)) return { id };
    this.seen.add(id);

    const record: InlineJobRecord = {
      id,
      name,
      payload: data,
      attempts: 0,
      delayMs: opts.delayMs,
    };
    while (record.attempts < this.maxAttempts) {
      record.attempts += 1;
      try {
        record.result = await this.handlers[name](data);
        delete record.error;
        this.completed.push(record);
        return { id };
      } catch (err) {
        record.error = err instanceof Error ? err.message : String(err);
        if (err instanceof PermanentJobError) break;
      }
    }
    this.deadLetters.push(record);
    return { id };
  }

  /** Inline jobs run at once, so there is never one left to remove. */
  async remove(_jobId: string): Promise<boolean> {
    return false;
  }

  async close(): Promise<void> {}
}

let shared: JobQueue | null = null;

/** The process-wide queue the API enqueues on. */
export function getJobQueue(): JobQueue {
  shared ??= new BullMqJobQueue();
  return shared;
}

/** The queue in use, without creating one (tests). */
export function peekJobQueue(): JobQueue | null {
  return shared;
}

/** Replace the queue (tests); returns the one it replaced. */
export function setJobQueue(queue: JobQueue | null): JobQueue | null {
  const previous = shared;
  shared = queue;
  return previous;
}

export async function closeJobQueue(): Promise<void> {
  const queue = shared;
  shared = null;
  if (queue) await queue.close();
}
