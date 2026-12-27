/**
 * Notifications (Phase 13).
 *
 * The request that causes a notification only queues an event (see
 * shared/notifications/events.ts). The worker then reads the record as it is
 * now, writes one in-app notification per recipient, and queues the email
 * or SMS the recipient wants. Each notification has a dedupe key unique per
 * user, and the email and SMS are queued at most once per notification, so
 * an event that runs twice (a retry, the sweep) never sends twice.
 *
 * Reminders are delayed events, 24 hours and 1 hour before the start. One
 * for a booking that was cancelled or moved is removed from the queue, and
 * if it runs anyway it sees the change and does nothing.
 */
import { doctorDisplayName } from "../../shared/utils/names.js";
import {
  ConsultationStatus,
  NotificationType,
  PaymentStatus,
  Prisma,
  type NotificationPreference,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { getJobQueue } from "../../infrastructure/jobs/job-queue.js";
import { captureError } from "../../infrastructure/observability/sentry.js";
import { NotFoundError } from "../../shared/errors/app-error.js";
import {
  notificationEventSchema,
  notificationJobId,
  REMINDER_LEADS,
  reminderJobId,
  type NotificationEvent,
  type ReminderLead,
} from "../../shared/notifications/events.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import { formatWhen } from "../../templates/email/layout.js";
import {
  renderEmail,
  type EmailTemplateName,
  type EmailVars,
} from "../../templates/email/index.js";

type PreferenceFlag = "bookingEmail" | "paymentEmail" | "reminderEmail";

export const DEFAULT_PREFERENCES = {
  bookingEmail: true,
  paymentEmail: true,
  reminderEmail: true,
  reminderSms: false,
  timeZone: null as string | null,
};
export type Preferences = typeof DEFAULT_PREFERENCES;

/** A late reminder still goes out if it is at most this late (the sweep). */
export const REMINDER_GRACE_MS = 30 * 60_000;

interface Recipient {
  id: string;
  email: string;
  isActive: boolean;
  firstName: string;
  fullName: string;
  phone: string | null;
  prefs: Preferences;
  timeZone: string;
}

interface Message {
  type: NotificationType;
  title: string;
  body: string;
  data: Record<string, string>;
  dedupeKey: string;
  email?: {
    /** Null: always sent (the recipient cannot turn it off). */
    pref: PreferenceFlag | null;
    template: EmailTemplateName;
    vars: Record<string, unknown>;
  };
  sms?: { body: string };
}

export interface DispatchResult {
  status: "sent" | "skipped";
  reason?: string;
  notifications?: number;
  emails?: number;
  sms?: number;
}

const appLink = (path: string) => `${env.APP_PUBLIC_URL}${path}`;
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
const typeLabel = (t: string) => t.toLowerCase();

const recipientSelect = {
  id: true,
  email: true,
  isActive: true,
  profile: { select: { firstName: true, lastName: true, phone: true } },
  notificationPrefs: true,
} satisfies Prisma.UserSelect;

type RecipientRow = Prisma.UserGetPayload<{ select: typeof recipientSelect }>;

export function preferencesOf(row: NotificationPreference | null): Preferences {
  if (!row) return { ...DEFAULT_PREFERENCES };
  return {
    bookingEmail: row.bookingEmail,
    paymentEmail: row.paymentEmail,
    reminderEmail: row.reminderEmail,
    reminderSms: row.reminderSms,
    timeZone: row.timeZone,
  };
}

function toRecipient(
  row: RecipientRow,
  fallbackName: string,
  opts: { doctor?: boolean } = {},
): Recipient {
  const first = row.profile?.firstName.trim() ?? "";
  const full = opts.doctor
    ? (doctorDisplayName(row.profile) ?? "")
    : [row.profile?.firstName, row.profile?.lastName]
        .map((s) => s?.trim())
        .filter(Boolean)
        .join(" ");
  const prefs = preferencesOf(row.notificationPrefs);
  return {
    id: row.id,
    email: row.email,
    isActive: row.isActive,
    firstName: clip(first || "there", 100),
    fullName: clip(full || fallbackName, 100),
    phone: row.profile?.phone ?? null,
    prefs,
    timeZone: prefs.timeZone ?? env.DEFAULT_TIMEZONE,
  };
}

const consultationInclude = {
  patient: { select: recipientSelect },
  doctor: { select: { user: { select: recipientSelect } } },
  payment: { select: { status: true } },
} satisfies Prisma.ConsultationInclude;

type LoadedConsultation = Prisma.ConsultationGetPayload<{
  include: typeof consultationInclude;
}>;

export class NotificationsService {
  constructor(private readonly clock: Clock = systemClock) {}

  // ---- queueing (request side) ------------------------------------------

  /**
   * Queues an event after the change it reports was committed. Never throws:
   * the change happened either way, and the sweep re-plans what matters
   * most (receipts, confirmations, reminders). A queueing failure is logged.
   */
  async queue(
    event: NotificationEvent,
    opts: { delayMs?: number } = {},
  ): Promise<boolean> {
    const jobId = notificationJobId(event);
    try {
      await getJobQueue().enqueue("notifications.dispatch", event, {
        jobId,
        delayMs: opts.delayMs,
      });
      return true;
    } catch (err) {
      logger.error(
        { err, kind: event.kind, jobId },
        "Could not queue notification",
      );
      captureError(err, { job: "notifications.dispatch", jobId });
      return false;
    }
  }

  /**
   * Plans the reminders of a scheduled booking. A reminder whose time has
   * passed is left out, unless `late` (the sweep) and it is at most
   * REMINDER_GRACE_MS late: then it goes now.
   */
  async scheduleReminders(
    c: { id: string; scheduledStartTime: Date },
    opts: { late?: boolean } = {},
  ): Promise<number> {
    const now = this.clock.now().getTime();
    const start = c.scheduledStartTime.getTime();
    if (start <= now) return 0;
    let planned = 0;
    for (const lead of Object.keys(REMINDER_LEADS) as ReminderLead[]) {
      const fireAt = start - REMINDER_LEADS[lead];
      const late = fireAt <= now;
      if (late && !(opts.late && now - fireAt <= REMINDER_GRACE_MS)) continue;
      const queued = await this.queue(
        {
          kind: "consultation.reminder",
          consultationId: c.id,
          startsAt: c.scheduledStartTime.toISOString(),
          lead,
        },
        { delayMs: late ? 0 : fireAt - now },
      );
      if (queued) planned += 1;
    }
    return planned;
  }

  /** Drops the planned reminders for a start time (cancelled or moved). */
  async cancelReminders(consultationId: string, startsAt: Date): Promise<void> {
    for (const lead of Object.keys(REMINDER_LEADS) as ReminderLead[]) {
      try {
        await getJobQueue().remove(
          reminderJobId(consultationId, startsAt, lead),
        );
      } catch (err) {
        // Harmless: the reminder checks the booking when it runs.
        logger.warn({ err, consultationId, lead }, "Could not remove reminder");
      }
    }
  }

  /** A payment went through and its booking is confirmed. */
  async onBookingPaid(payment: {
    id: string;
    consultationId: string;
  }): Promise<void> {
    await this.queue({ kind: "payment.receipt", paymentId: payment.id });
    await this.queue({
      kind: "booking.confirmed",
      consultationId: payment.consultationId,
    });
    const c = await prisma.consultation.findUnique({
      where: { id: payment.consultationId },
      select: { id: true, scheduledStartTime: true, status: true },
    });
    if (c?.status === ConsultationStatus.SCHEDULED) {
      await this.scheduleReminders(c);
    }
  }

  // ---- delivering (worker side) -----------------------------------------

  async dispatch(input: NotificationEvent): Promise<DispatchResult> {
    const event = notificationEventSchema.parse(input);
    const planned = await this.plan(event);
    if ("skip" in planned) {
      logger.info(
        { kind: event.kind, reason: planned.skip },
        "Notification not needed",
      );
      return { status: "skipped", reason: planned.skip };
    }
    const result: DispatchResult = {
      status: "sent",
      notifications: 0,
      emails: 0,
      sms: 0,
    };
    for (const [recipient, message] of planned.messages) {
      if (!recipient.isActive) continue;
      const out = await this.deliver(recipient, message);
      result.notifications! += 1;
      if (out.email) result.emails! += 1;
      if (out.sms) result.sms! += 1;
    }
    return result;
  }

  private async deliver(
    r: Recipient,
    m: Message,
  ): Promise<{ email: boolean; sms: boolean }> {
    await prisma.notification.createMany({
      data: [
        {
          userId: r.id,
          type: m.type,
          title: m.title,
          body: m.body,
          data: m.data,
          dedupeKey: m.dedupeKey,
        },
      ],
      skipDuplicates: true,
    });
    const row = await prisma.notification.findUniqueOrThrow({
      where: { userId_dedupeKey: { userId: r.id, dedupeKey: m.dedupeKey } },
    });
    let email = false;
    let sms = false;
    const queue = getJobQueue();
    if (
      m.email &&
      !row.emailQueuedAt &&
      (m.email.pref === null || r.prefs[m.email.pref])
    ) {
      const vars = m.email.vars as EmailVars<EmailTemplateName>;
      // A wrong variable is a bug: it throws here, before anything is queued.
      renderEmail(m.email.template, vars);
      await queue.enqueue(
        "email.send",
        { to: r.email, template: m.email.template, vars },
        { jobId: `notification-email.${row.id}` },
      );
      await prisma.notification.update({
        where: { id: row.id },
        data: { emailQueuedAt: this.clock.now() },
      });
      email = true;
    }
    if (m.sms && !row.smsQueuedAt && r.prefs.reminderSms && r.phone) {
      await queue.enqueue(
        "sms.send",
        { to: r.phone, body: m.sms.body },
        { jobId: `notification-sms.${row.id}` },
      );
      await prisma.notification.update({
        where: { id: row.id },
        data: { smsQueuedAt: this.clock.now() },
      });
      sms = true;
    }
    return { email, sms };
  }

  private async loadConsultation(id: string) {
    return prisma.consultation.findUnique({
      where: { id },
      include: consultationInclude,
    });
  }

  private parties(c: LoadedConsultation) {
    return {
      patient: toRecipient(c.patient, "Patient"),
      doctor: toRecipient(c.doctor.user, "Your doctor", { doctor: true }),
    };
  }

  private async plan(
    e: NotificationEvent,
  ): Promise<{ skip: string } | { messages: [Recipient, Message][] }> {
    switch (e.kind) {
      case "booking.confirmed":
        return this.planConfirmed(e.consultationId);
      case "booking.cancelled":
        return this.planCancelled(e.consultationId, e.notifyDoctor);
      case "booking.rescheduled":
        return this.planRescheduled(e.consultationId, new Date(e.startsAt));
      case "payment.receipt":
        return this.planReceipt(e.paymentId);
      case "consultation.reminder":
        return this.planReminder(
          e.consultationId,
          new Date(e.startsAt),
          e.lead,
        );
      case "verification.decided":
        return this.planVerification(e.doctorId, e.outcome, e.ref);
      case "password.changed":
        return this.planPasswordChanged(e.userId, e.ref);
    }
  }

  private async planConfirmed(id: string) {
    const c = await this.loadConsultation(id);
    if (!c) return { skip: "consultation not found" };
    if (
      c.status !== ConsultationStatus.SCHEDULED &&
      c.status !== ConsultationStatus.IN_PROGRESS
    ) {
      return { skip: `consultation is ${c.status}` };
    }
    const { patient, doctor } = this.parties(c);
    const data = { consultationId: c.id, bookingReference: c.bookingReference };
    const key = `booking.confirmed:${c.id}`;
    const type = typeLabel(c.consultationType);
    return {
      messages: [
        [
          patient,
          {
            type: NotificationType.BOOKING_CONFIRMED,
            title: "Consultation booked",
            body: `Your ${type} consultation with ${doctor.fullName} on ${formatWhen(c.scheduledStartTime, patient.timeZone)} is confirmed. Reference ${c.bookingReference}.`,
            data,
            dedupeKey: key,
            email: {
              pref: "bookingEmail",
              template: "booking-confirmed",
              vars: {
                firstName: patient.firstName,
                doctorName: doctor.fullName,
                bookingReference: c.bookingReference,
                startsAt: c.scheduledStartTime.toISOString(),
                timeZone: patient.timeZone,
                manageUrl: appLink(`/bookings/${c.id}`),
              },
            },
          },
        ],
        [
          doctor,
          {
            type: NotificationType.BOOKING_RECEIVED,
            title: "New booking",
            body: `${patient.fullName} booked a ${type} consultation on ${formatWhen(c.scheduledStartTime, doctor.timeZone)}. Reference ${c.bookingReference}.`,
            data,
            dedupeKey: key,
          },
        ],
      ] as [Recipient, Message][],
    };
  }

  private async planCancelled(id: string, notifyDoctor: boolean) {
    const c = await this.loadConsultation(id);
    if (!c) return { skip: "consultation not found" };
    if (c.status !== ConsultationStatus.CANCELLED) {
      return { skip: `consultation is ${c.status}` };
    }
    const { patient, doctor } = this.parties(c);
    const refundPending =
      c.payment?.status === PaymentStatus.REFUND_PENDING ||
      c.payment?.status === PaymentStatus.REFUNDED;
    const data = { consultationId: c.id, bookingReference: c.bookingReference };
    const key = `booking.cancelled:${c.id}`;
    const message = (r: Recipient, refund: boolean): Message => ({
      type: NotificationType.BOOKING_CANCELLED,
      title: "Consultation cancelled",
      body:
        `Consultation ${c.bookingReference} on ${formatWhen(c.scheduledStartTime, r.timeZone)} was cancelled.` +
        (refund
          ? " Your payment will be refunded to the original payment method."
          : ""),
      data,
      dedupeKey: key,
      email: {
        pref: "bookingEmail",
        template: "booking-cancelled",
        vars: {
          firstName: r.firstName,
          bookingReference: c.bookingReference,
          startsAt: c.scheduledStartTime.toISOString(),
          timeZone: r.timeZone,
          refundPending: refund,
        },
      },
    });
    const messages: [Recipient, Message][] = [
      [patient, message(patient, refundPending)],
    ];
    if (notifyDoctor) messages.push([doctor, message(doctor, false)]);
    return { messages };
  }

  private async planRescheduled(id: string, startsAt: Date) {
    const c = await this.loadConsultation(id);
    if (!c) return { skip: "consultation not found" };
    if (c.status !== ConsultationStatus.SCHEDULED) {
      return { skip: `consultation is ${c.status}` };
    }
    if (c.scheduledStartTime.getTime() !== startsAt.getTime()) {
      return { skip: "moved again since" };
    }
    const { patient, doctor } = this.parties(c);
    const data = {
      consultationId: c.id,
      bookingReference: c.bookingReference,
      startsAt: startsAt.toISOString(),
    };
    const key = `booking.rescheduled:${c.id}:${startsAt.getTime()}`;
    return {
      messages: [
        [
          patient,
          {
            type: NotificationType.BOOKING_RESCHEDULED,
            title: "Consultation moved",
            body: `Consultation ${c.bookingReference} with ${doctor.fullName} now takes place on ${formatWhen(startsAt, patient.timeZone)}.`,
            data,
            dedupeKey: key,
            email: {
              pref: "bookingEmail",
              template: "booking-rescheduled",
              vars: {
                firstName: patient.firstName,
                doctorName: doctor.fullName,
                bookingReference: c.bookingReference,
                startsAt: startsAt.toISOString(),
                timeZone: patient.timeZone,
                manageUrl: appLink(`/bookings/${c.id}`),
              },
            },
          },
        ],
        [
          doctor,
          {
            type: NotificationType.BOOKING_RESCHEDULED,
            title: "Booking moved",
            body: `${patient.fullName} moved consultation ${c.bookingReference} to ${formatWhen(startsAt, doctor.timeZone)}.`,
            data,
            dedupeKey: key,
          },
        ],
      ] as [Recipient, Message][],
    };
  }

  private async planReceipt(paymentId: string) {
    const p = await prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        consultation: {
          select: {
            id: true,
            bookingReference: true,
            patient: { select: recipientSelect },
          },
        },
      },
    });
    if (!p) return { skip: "payment not found" };
    if (!p.paidAt) return { skip: `payment is ${p.status}` };
    const patient = toRecipient(p.consultation.patient, "Patient");
    const amount = p.amount.toFixed(2);
    return {
      messages: [
        [
          patient,
          {
            type: NotificationType.PAYMENT_RECEIPT,
            title: "Payment received",
            body: `We received ${p.currency} ${amount} for consultation ${p.consultation.bookingReference}.`,
            data: {
              paymentId: p.id,
              consultationId: p.consultation.id,
              bookingReference: p.consultation.bookingReference,
            },
            dedupeKey: `payment.receipt:${p.id}`,
            email: {
              pref: "paymentEmail",
              template: "payment-receipt",
              vars: {
                firstName: patient.firstName,
                bookingReference: p.consultation.bookingReference,
                amount,
                currency: p.currency,
                paidAt: p.paidAt.toISOString(),
                timeZone: patient.timeZone,
                manageUrl: appLink(`/bookings/${p.consultation.id}`),
              },
            },
          },
        ],
      ] as [Recipient, Message][],
    };
  }

  private async planReminder(id: string, startsAt: Date, lead: ReminderLead) {
    const c = await this.loadConsultation(id);
    if (!c) return { skip: "consultation not found" };
    if (c.status !== ConsultationStatus.SCHEDULED) {
      return { skip: `consultation is ${c.status}` };
    }
    if (c.scheduledStartTime.getTime() !== startsAt.getTime()) {
      return { skip: "booking was moved" };
    }
    if (this.clock.now() >= startsAt) return { skip: "already started" };
    const { patient, doctor } = this.parties(c);
    const data = {
      consultationId: c.id,
      bookingReference: c.bookingReference,
      startsAt: startsAt.toISOString(),
    };
    const key = `reminder:${c.id}:${startsAt.getTime()}:${lead}`;
    const title =
      lead === "1h" ? "Consultation in about an hour" : "Consultation tomorrow";
    const message = (r: Recipient, withName: string): Message => {
      const when = formatWhen(startsAt, r.timeZone);
      return {
        type: NotificationType.CONSULTATION_REMINDER,
        title,
        body: `Your consultation with ${withName} starts on ${when}.`,
        data,
        dedupeKey: key,
        email: {
          pref: "reminderEmail",
          template: "consultation-reminder",
          vars: {
            firstName: r.firstName,
            withName,
            startsAt: startsAt.toISOString(),
            timeZone: r.timeZone,
            lead,
            joinUrl: appLink(`/consultations/${c.id}`),
          },
        },
        // No names or clinical detail in a text message.
        sms: {
          body: `Reminder: consultation ${c.bookingReference} starts ${when}. Join from the app.`,
        },
      };
    };
    return {
      messages: [
        [patient, message(patient, doctor.fullName)],
        [doctor, message(doctor, patient.fullName)],
      ] as [Recipient, Message][],
    };
  }

  private async planVerification(
    doctorId: string,
    outcome: "APPROVED" | "REJECTED" | "REVOKED",
    ref: string,
  ) {
    const doctor = await prisma.doctor.findUnique({
      where: { id: doctorId },
      select: { user: { select: recipientSelect } },
    });
    if (!doctor) return { skip: "doctor not found" };
    const r = toRecipient(doctor.user, "Doctor", { doctor: true });
    const text = {
      APPROVED: [
        "Verification approved",
        "Your credentials were approved. Your profile shows the verified badge and patients can book you.",
      ],
      REJECTED: [
        "Verification needs changes",
        "Your verification request was not approved. See the reviewer's note and submit a new request.",
      ],
      REVOKED: [
        "Verified badge removed",
        "Your verified badge was removed. Patients can't book you until your credentials are reviewed again.",
      ],
    }[outcome];
    return {
      messages: [
        [
          r,
          {
            type: NotificationType.VERIFICATION_DECISION,
            title: text[0]!,
            body: text[1]!,
            data: { outcome },
            dedupeKey: `verification:${ref}:${outcome}`,
            // The email went out with the decision (it carries the reason).
          },
        ],
      ] as [Recipient, Message][],
    };
  }

  private async planPasswordChanged(userId: string, ref: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: recipientSelect,
    });
    if (!user) return { skip: "user not found" };
    return {
      messages: [
        [
          toRecipient(user, "User"),
          {
            type: NotificationType.PASSWORD_CHANGED,
            title: "Password changed",
            body: "Your password was changed and every device was signed out. If this wasn't you, reset your password now.",
            data: {},
            dedupeKey: `password.changed:${ref}`,
          },
        ],
      ] as [Recipient, Message][],
    };
  }

  // ---- the sweep ----------------------------------------------------------

  /**
   * Plans what a lost job would have done, and deletes old notifications:
   * - reminders of bookings starting in the next 24 hours (a planned one is
   *   the same job, so it is not queued twice; one that already went out
   *   has a notification and is not sent again);
   * - receipts and confirmations of payments made in the last day that
   *   have no receipt notification.
   */
  async sweep(): Promise<{
    reminders: number;
    receipts: number;
    deleted: number;
  }> {
    const now = this.clock.now();
    const upcoming = await prisma.consultation.findMany({
      where: {
        status: ConsultationStatus.SCHEDULED,
        scheduledStartTime: {
          gt: now,
          lte: new Date(
            now.getTime() + REMINDER_LEADS["24h"] + REMINDER_GRACE_MS,
          ),
        },
      },
      select: { id: true, scheduledStartTime: true },
      orderBy: { scheduledStartTime: "asc" },
      take: 5000,
    });
    let reminders = 0;
    for (const c of upcoming) {
      reminders += await this.scheduleReminders(c, { late: true });
    }

    const unreceipted = await prisma.$queryRaw<
      { id: string; consultationId: string }[]
    >`
      SELECT p.id, p."consultationId"
      FROM payments p
      JOIN consultations c ON c.id = p."consultationId"
      WHERE p."paidAt" > ${new Date(now.getTime() - 24 * 3600_000)}
        AND p."paidAt" <= ${new Date(now.getTime() - 2 * 60_000)}
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
          WHERE n."userId" = c."patientId"
            AND n."dedupeKey" = 'payment.receipt:' || p.id::text
        )
      LIMIT 1000`;
    for (const p of unreceipted) {
      await this.queue({ kind: "payment.receipt", paymentId: p.id });
      await this.queue({
        kind: "booking.confirmed",
        consultationId: p.consultationId,
      });
    }

    const deleted = await this.deleteExpired(now);
    if (reminders || unreceipted.length || deleted) {
      logger.info(
        { reminders, receipts: unreceipted.length, deleted },
        "Notification sweep",
      );
    }
    return { reminders, receipts: unreceipted.length, deleted };
  }

  /** Deletes notifications past retention, a batch at a time. */
  async deleteExpired(now = this.clock.now()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - env.NOTIFICATION_RETENTION_DAYS * 24 * 3600_000,
    );
    let total = 0;
    for (;;) {
      const n = await prisma.$executeRaw`
        DELETE FROM notifications WHERE id IN (
          SELECT id FROM notifications WHERE "createdAt" < ${cutoff} LIMIT 5000
        )`;
      total += n;
      if (n < 5000) return total;
    }
  }

  // ---- the user's own notifications ----------------------------------------

  async list(
    userId: string,
    q: { page: number; limit: number; unread?: boolean },
  ) {
    const where: Prisma.NotificationWhereInput = {
      userId,
      ...(q.unread ? { readAt: null } : {}),
    };
    const [items, total, unread] = await prisma.$transaction(
      [
        prisma.notification.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
        }),
        prisma.notification.count({ where }),
        prisma.notification.count({ where: { userId, readAt: null } }),
      ],
      SNAPSHOT_READ,
    );
    return { items, total, unread };
  }

  async unreadCount(userId: string): Promise<number> {
    return prisma.notification.count({ where: { userId, readAt: null } });
  }

  /** Marks one read; reading it again keeps the first time. */
  async markRead(userId: string, id: string) {
    await prisma.notification.updateMany({
      where: { id, userId, readAt: null },
      data: { readAt: this.clock.now() },
    });
    const row = await prisma.notification.findFirst({ where: { id, userId } });
    // Someone else's notification is as invisible as a missing one.
    if (!row) throw new NotFoundError("Notification", id);
    return row;
  }

  async markAllRead(userId: string): Promise<number> {
    const { count } = await prisma.notification.updateMany({
      where: { userId, readAt: null },
      data: { readAt: this.clock.now() },
    });
    return count;
  }

  async getPreferences(userId: string): Promise<Preferences> {
    return preferencesOf(
      await prisma.notificationPreference.findUnique({ where: { userId } }),
    );
  }

  async updatePreferences(
    userId: string,
    input: Partial<Preferences>,
  ): Promise<Preferences> {
    const row = await prisma.notificationPreference.upsert({
      where: { userId },
      create: { userId, ...input },
      update: input,
    });
    return preferencesOf(row);
  }
}

export const notificationsService = new NotificationsService();
