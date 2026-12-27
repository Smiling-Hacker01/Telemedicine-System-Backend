/**
 * The background worker process (Phase 8): runs queued jobs (email, SMS, ending calls,
 * refunds, invoices)
 * and the recurring ones (booking maintenance, clean-up, slot generation,
 * payment sweep).
 * Start one or more next to the API: `node dist/worker.js`.
 */
import {
  initSentry,
  captureError,
  flushSentry,
} from "./infrastructure/observability/sentry.js";
import { env } from "./config/environment.js";
import { logger } from "./config/logger.js";
import { prisma } from "./config/database.js";
import { closeRedis } from "./config/redis.js";
import { createMailer } from "./infrastructure/email/mailer.js";
import { createSmsSender } from "./infrastructure/sms/sms-sender.js";
import {
  getObjectStorage,
  prepareDevStorage,
} from "./infrastructure/storage/object-storage.js";
import { createJobHandlers } from "./infrastructure/jobs/handlers.js";
import {
  BullMqJobQueue,
  bullPrefix,
  createBullConnection,
} from "./infrastructure/jobs/job-queue.js";
import {
  scheduleRecurringJobs,
  startJobWorker,
} from "./infrastructure/jobs/job-worker.js";
import { runBookingMaintenance } from "./modules/bookings/booking-maintenance.js";
import { scheduleTemplatesService } from "./modules/availability/templates.service.js";
import { filesService } from "./modules/files/files.service.js";
import { videoService } from "./modules/video/video.service.js";
import { invoicesService } from "./modules/payments/invoices.service.js";
import { sweepPayments } from "./modules/payments/payments-sweep.js";
import { refundsService } from "./modules/payments/refunds.service.js";
import { identityService } from "./modules/auth/identity.service.js";
import { notificationsService } from "./modules/notifications/notifications.service.js";

async function main() {
  initSentry();
  await prepareDevStorage();
  const mailer = createMailer();
  const handlers = createJobHandlers({
    mailer,
    sms: createSmsSender(),
    runBookingMaintenance: () => runBookingMaintenance(),
    cleanupExpiredUploads: () => filesService.cleanupExpiredUploads(),
    cleanupStaleTokens: () => identityService.cleanupStaleTokens(),
    generateSlots: () => scheduleTemplatesService.generateAll(),
    closeVideoRoom: (consultationId) => videoService.closeRoom(consultationId),
    submitRefund: (refundId) => refundsService.submit(refundId),
    issueInvoice: (paymentId) => invoicesService.issue(paymentId),
    sweepPayments: () => sweepPayments(),
    dispatchNotification: (event) => notificationsService.dispatch(event),
    sweepNotifications: () => notificationsService.sweep(),
  });

  const queue = new BullMqJobQueue();
  await scheduleRecurringJobs(queue.queue, {
    bookingMaintenanceSec: env.BOOKING_MAINTENANCE_INTERVAL_SEC,
  });

  const connection = createBullConnection("worker");
  const worker = startJobWorker({
    connection,
    prefix: bullPrefix(),
    handlers,
    concurrency: env.JOB_CONCURRENCY,
    onDeadLetter: (dead) =>
      captureError(dead.error, {
        job: dead.name,
        jobId: dead.id,
      }),
  });
  logger.info({ concurrency: env.JOB_CONCURRENCY }, "Job worker started");

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`Received ${signal}. Finishing running jobs...`);
    try {
      // Waits for jobs in progress; nothing new is picked up.
      await worker.close();
      await connection.quit().catch(() => connection.disconnect());
      await queue.close();
      mailer.close?.();
      getObjectStorage().destroy();
      await prisma.$disconnect();
      await closeRedis();
      await flushSentry();
      logger.info("Worker shut down cleanly");
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "Error during worker shutdown");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  logger.fatal({ err }, "Job worker failed to start");
  process.exit(1);
});
