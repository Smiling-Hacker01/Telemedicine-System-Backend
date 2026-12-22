/**
 * Background jobs end to end (Phase 8): BullMQ on the real Redis, email to
 * Mailpit, the dev SMS outbox and its rate limit.
 *
 * Each test gets its own BullMQ prefix, so runs never see each other's jobs.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Job, Worker } from "bullmq";
import { Redis } from "ioredis";
import { env } from "../../src/config/environment.js";
import { getRedisClient } from "../../src/config/redis.js";
import {
  BullMqJobQueue,
  InlineJobQueue,
  closeJobQueue,
  createBullConnection,
  getJobQueue,
  setJobQueue,
} from "../../src/infrastructure/jobs/job-queue.js";
import {
  createJobHandlers,
  type JobHandlerDeps,
} from "../../src/infrastructure/jobs/handlers.js";
import {
  scheduleRecurringJobs,
  startJobWorker,
  type DeadLetter,
} from "../../src/infrastructure/jobs/job-worker.js";
import {
  MemoryMailer,
  SmtpMailer,
  type Mailer,
} from "../../src/infrastructure/email/mailer.js";
import {
  DevSmsSender,
  SMS_OUTBOX_KEY,
} from "../../src/infrastructure/sms/sms-sender.js";
import { TooManyRequestsError } from "../../src/shared/errors/app-error.js";

const MAILPIT_API = "http://localhost:8026/api/v1";

interface Harness {
  queue: BullMqJobQueue;
  worker: Worker;
  deadLetters: DeadLetter[];
  prefix: string;
  close(): Promise<void>;
}

const open: Harness[] = [];
const connections: Redis[] = [];

async function harness(
  deps: Partial<JobHandlerDeps> = {},
  opts: { attempts?: number; concurrency?: number } = {},
): Promise<Harness> {
  const prefix = `${env.REDIS_KEY_PREFIX}bulltest-${randomUUID()}`;
  const queue = new BullMqJobQueue(createBullConnection("producer"), {
    prefix,
    attempts: opts.attempts ?? 3,
    retryBaseDelayMs: 20,
  });
  const deadLetters: DeadLetter[] = [];
  const connection = createBullConnection("worker");
  connections.push(connection);
  const worker = startJobWorker({
    connection,
    prefix,
    concurrency: opts.concurrency ?? 2,
    handlers: createJobHandlers({
      mailer: new MemoryMailer(),
      sms: { send: async () => ({ id: "sms" }) },
      runBookingMaintenance: async () => ({ expired: 0 }),
      cleanupExpiredUploads: async () => ({ expired: 0 }),
      cleanupStaleTokens: async () => 0,
      generateSlots: async () => 0,
      closeVideoRoom: async () => 0,
      submitRefund: async () => 0,
      issueInvoice: async () => 0,
      sweepPayments: async () => 0,
      dispatchNotification: async () => 0,
      sweepNotifications: async () => 0,
      ...deps,
    }),
    onDeadLetter: (d) => deadLetters.push(d),
  });
  await worker.waitUntilReady();
  const h: Harness = {
    queue,
    worker,
    deadLetters,
    prefix,
    close: async () => {
      await worker.close();
      await queue.queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close();
    },
  };
  open.push(h);
  return h;
}

async function settle(
  h: Harness,
  id: string,
  timeoutMs = 10_000,
): Promise<{ state: string; job: Job }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await h.queue.queue.getJobState(id);
    if (state === "completed" || state === "failed") {
      // Read the job after it settled, so its fields are final.
      return { state, job: (await h.queue.queue.getJob(id))! };
    }
    if (Date.now() > deadline) throw new Error(`job ${id} still ${state}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const resetEmail = (to: string) => ({
  to,
  template: "password-reset" as const,
  vars: {
    firstName: "Asha",
    resetUrl: "https://app.example/reset?t=abc",
    expiresInMinutes: 30,
  },
});

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

afterAll(async () => {
  for (const c of connections) await c.quit().catch(() => c.disconnect());
});

describe("job queue on Redis", () => {
  it("runs a job and records its result", async () => {
    const mailer = new MemoryMailer();
    const h = await harness({ mailer });
    const { id } = await h.queue.enqueue(
      "email.send",
      resetEmail("a@example.com"),
    );
    const { state, job } = await settle(h, id);
    expect(state).toBe("completed");
    expect(job.returnvalue).toMatchObject({ messageId: expect.any(String) });
    expect(mailer.sent).toHaveLength(1);
  });

  it("keys live under the service's Redis namespace", async () => {
    const h = await harness();
    await h.queue.enqueue("files.cleanup", {});
    const raw = new Redis(env.REDIS_URL);
    connections.push(raw);
    const keys = await raw.keys(`${h.prefix}:*`);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.startsWith(env.REDIS_KEY_PREFIX))).toBe(true);
  });

  it("retries a failing job with backoff until it succeeds", async () => {
    let calls = 0;
    const times: number[] = [];
    const mailer: Mailer = {
      send: async () => {
        times.push(Date.now());
        calls += 1;
        if (calls < 3) throw new Error(`smtp down ${calls}`);
        return { messageId: "ok" };
      },
    };
    const h = await harness({ mailer });
    const { id } = await h.queue.enqueue(
      "email.send",
      resetEmail("b@example.com"),
    );
    const { state } = await settle(h, id);
    expect(state).toBe("completed");
    expect(calls).toBe(3);
    // Exponential: about 20 ms, then about 40 ms.
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(15);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(30);
    expect(h.deadLetters).toEqual([]);
  });

  it("dead-letters a job after its last attempt, once", async () => {
    let calls = 0;
    const mailer: Mailer = {
      send: async () => {
        calls += 1;
        throw new Error("smtp down");
      },
    };
    const h = await harness({ mailer }, { attempts: 3 });
    const { id } = await h.queue.enqueue(
      "email.send",
      resetEmail("c@example.com"),
    );
    const { state, job } = await settle(h, id);
    expect(state).toBe("failed");
    expect(calls).toBe(3);
    expect(job.attemptsMade).toBe(3);
    expect(job.failedReason).toBe("smtp down");
    expect(h.deadLetters).toHaveLength(1);
    expect(h.deadLetters[0]).toMatchObject({
      id,
      name: "email.send",
      attemptsMade: 3,
    });
    // Dead letters stay inspectable (and retryable) in the failed set.
    expect((await h.queue.queue.getFailed()).map((j) => j.id)).toContain(id);
  });

  it("does not retry a permanent failure", async () => {
    const mailer = new MemoryMailer();
    const h = await harness({ mailer }, { attempts: 5 });
    const bad = resetEmail("d@example.com");
    const { id } = await h.queue.enqueue("email.send", {
      ...bad,
      vars: { ...bad.vars, resetUrl: "javascript:alert(1)" },
    });
    const { state, job } = await settle(h, id);
    expect(state).toBe("failed");
    expect(job.attemptsMade).toBe(1);
    expect(mailer.sent).toHaveLength(0);
    expect(h.deadLetters).toHaveLength(1);
  });

  it("fails an unknown job without retrying", async () => {
    const h = await harness({}, { attempts: 5 });
    const job = await h.queue.queue.add("does.not.exist", {});
    const { state, job: done } = await settle(h, job.id!);
    expect(state).toBe("failed");
    expect(done.attemptsMade).toBe(1);
    expect(done.failedReason).toMatch(/Unknown job/);
  });

  it("queues a job id once", async () => {
    const mailer = new MemoryMailer();
    const h = await harness({ mailer });
    const first = await h.queue.enqueue(
      "email.send",
      resetEmail("e@example.com"),
      {
        jobId: "reset.user-1.token-1",
      },
    );
    const second = await h.queue.enqueue(
      "email.send",
      resetEmail("e@example.com"),
      {
        jobId: "reset.user-1.token-1",
      },
    );
    expect(second.id).toBe(first.id);
    await settle(h, first.id);
    await new Promise((r) => setTimeout(r, 100));
    expect(mailer.sent).toHaveLength(1);
  });

  it("holds a delayed job until it is due", async () => {
    const mailer = new MemoryMailer();
    const h = await harness({ mailer });
    const started = Date.now();
    const { id } = await h.queue.enqueue(
      "email.send",
      resetEmail("f@example.com"),
      {
        delayMs: 400,
      },
    );
    expect(await (await h.queue.queue.getJob(id))!.getState()).toBe("delayed");
    await settle(h, id);
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(mailer.sent).toHaveLength(1);
  });

  it("shutting down lets running jobs finish", async () => {
    let finished = false;
    let release!: () => void;
    const started = new Promise<void>((r) => (release = r));
    const h = await harness({
      cleanupExpiredUploads: async () => {
        release();
        await new Promise((r) => setTimeout(r, 300));
        finished = true;
        return { expired: 0 };
      },
    });
    const { id } = await h.queue.enqueue("files.cleanup", {});
    await started;
    await h.worker.close();
    expect(finished).toBe(true);
    expect(await (await h.queue.queue.getJob(id))!.getState()).toBe(
      "completed",
    );
  });

  it("keeps recurring jobs scheduled once, however many workers start", async () => {
    let maintenanceRuns = 0;
    const h = await harness({
      runBookingMaintenance: async () => {
        maintenanceRuns += 1;
        return {};
      },
    });
    await scheduleRecurringJobs(h.queue.queue, { bookingMaintenanceSec: 1 });
    await scheduleRecurringJobs(h.queue.queue, { bookingMaintenanceSec: 1 });
    const schedulers = await h.queue.queue.getJobSchedulers();
    expect(schedulers.map((s) => s.key).sort()).toEqual([
      "auth.tokens.cleanup",
      "availability.generate",
      "bookings.maintenance",
      "files.cleanup",
      "notifications.sweep",
      "payments.sweep",
    ]);
    expect(
      schedulers.find((s) => s.key === "availability.generate")!.every,
    ).toBe(86_400_000);
    expect(schedulers.find((s) => s.key === "auth.tokens.cleanup")!.every).toBe(
      3_600_000,
    );
    expect(schedulers.find((s) => s.key === "files.cleanup")!.every).toBe(
      300_000,
    );
    await new Promise((r) => setTimeout(r, 1500));
    expect(maintenanceRuns).toBeGreaterThanOrEqual(1);

    // Interval 0 turns maintenance off.
    await scheduleRecurringJobs(h.queue.queue, { bookingMaintenanceSec: 0 });
    expect(
      (await h.queue.queue.getJobSchedulers()).map((s) => s.key).sort(),
    ).toEqual([
      "auth.tokens.cleanup",
      "availability.generate",
      "files.cleanup",
      "notifications.sweep",
      "payments.sweep",
    ]);
  });
});

describe("the process-wide queue", () => {
  it("is created once, can be replaced (tests) and closed", async () => {
    setJobQueue(null);
    const shared = getJobQueue();
    expect(shared).toBeInstanceOf(BullMqJobQueue);
    expect(getJobQueue()).toBe(shared);
    await closeJobQueue();
    await closeJobQueue(); // nothing left to close

    const inline = new InlineJobQueue(
      createJobHandlers({
        mailer: new MemoryMailer(),
        sms: { send: async () => ({ id: "s" }) },
        runBookingMaintenance: async () => 0,
        cleanupExpiredUploads: async () => 0,
        cleanupStaleTokens: async () => 0,
        generateSlots: async () => 0,
        closeVideoRoom: async () => 0,
        submitRefund: async () => 0,
        issueInvoice: async () => 0,
        sweepPayments: async () => 0,
        dispatchNotification: async () => 0,
        sweepNotifications: async () => 0,
      }),
    );
    expect(setJobQueue(inline)).toBeNull();
    expect(getJobQueue()).toBe(inline);
    await getJobQueue().enqueue("files.cleanup", {});
    expect(inline.completed).toHaveLength(1);
    expect(setJobQueue(null)).toBe(inline);
  });
});

describe("email delivery (Mailpit)", () => {
  async function findMessage(to: string, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await fetch(
        `${MAILPIT_API}/search?query=${encodeURIComponent(`to:"${to}"`)}`,
      );
      const body = (await res.json()) as {
        messages: Array<{ ID: string; Subject: string }>;
      };
      if (body.messages.length > 0) {
        const msg = await fetch(
          `${MAILPIT_API}/message/${body.messages[0]!.ID}`,
        );
        return {
          count: body.messages.length,
          message: (await msg.json()) as {
            Subject: string;
            From: { Address: string };
            Text: string;
            HTML: string;
          },
        };
      }
      if (Date.now() > deadline) throw new Error(`no email for ${to}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it("a queued email reaches the SMTP server, rendered", async () => {
    const mailer = new SmtpMailer();
    const h = await harness({ mailer });
    const to = `phase8.${randomUUID()}@example.com`;
    const { id } = await h.queue.enqueue("email.send", resetEmail(to));
    expect((await settle(h, id)).state).toBe("completed");
    const { count, message } = await findMessage(to);
    mailer.close();
    expect(count).toBe(1);
    expect(message.Subject).toBe("Reset your password");
    expect(message.From.Address).toBe("no-reply@amrutam.local");
    expect(message.Text).toContain("https://app.example/reset?t=abc");
    expect(message.HTML).toContain("Reset password");
  });

  it("an unreachable SMTP server is retried, then dead-lettered", async () => {
    const mailer = new SmtpMailer({
      host: "127.0.0.1",
      port: 1, // nothing listens here
      secure: false,
      user: undefined,
      password: undefined,
      from: env.MAIL_FROM,
    });
    const h = await harness({ mailer }, { attempts: 2 });
    const { id } = await h.queue.enqueue(
      "email.send",
      resetEmail("g@example.com"),
    );
    const { state, job } = await settle(h, id, 15_000);
    mailer.close();
    expect(state).toBe("failed");
    expect(job.attemptsMade).toBe(2);
    expect(job.failedReason).toMatch(/ECONNREFUSED|connect/i);
  });
});

describe("dev SMS outbox", () => {
  const redis = getRedisClient();
  let phone: string;

  beforeAll(() => {
    // A number unique to this run, so its hourly allowance starts at zero.
    const n = Math.floor(Math.random() * 1e9)
      .toString()
      .padStart(9, "0");
    phone = `9${n}`;
  });

  afterAll(async () => {
    const raw = new Redis(env.REDIS_URL);
    const keys = await raw.keys(`${env.REDIS_KEY_PREFIX}sms:rate:*`);
    if (keys.length) await raw.del(...keys);
    await raw.quit();
  });

  it("writes a normalised message to the outbox and limits each number per hour", async () => {
    const sms = new DevSmsSender(redis);
    const { id } = await sms.send({ to: phone, body: "Your code is 123456" });
    const latest = JSON.parse((await redis.lrange(SMS_OUTBOX_KEY, 0, 0))[0]!);
    expect(latest).toMatchObject({
      id,
      to: `+91${phone}`,
      body: "Your code is 123456",
    });

    for (let i = 1; i < env.SMS_RATE_LIMIT_PER_HOUR; i++) {
      await sms.send({ to: phone, body: `m${i}` });
    }
    await expect(
      sms.send({ to: phone, body: "one too many" }),
    ).rejects.toBeInstanceOf(TooManyRequestsError);

    // The allowance key expires and never contains the number itself.
    const raw = new Redis(env.REDIS_URL);
    const keys = await raw.keys(`${env.REDIS_KEY_PREFIX}sms:rate:*`);
    const ttls = await Promise.all(keys.map((k) => raw.ttl(k)));
    await raw.quit();
    expect(keys.some((k) => k.includes(phone))).toBe(false);
    expect(ttls.every((t) => t > 0 && t <= 3600)).toBe(true);
  });

  it("rejects bad numbers and bodies before counting them", async () => {
    const sms = new DevSmsSender(redis);
    await expect(sms.send({ to: "12345", body: "x" })).rejects.toThrow(
      /E\.164/,
    );
    await expect(sms.send({ to: "+14155550199", body: "" })).rejects.toThrow(
      /SMS body/,
    );
    await expect(
      sms.send({ to: "+14155550199", body: "x".repeat(1531) }),
    ).rejects.toThrow(/SMS body/);
  });
});
