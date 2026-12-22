/**
 * Email templates. Each one validates its variables (a missing or wrong
 * variable is an error, never a half-filled email), escapes them, and has a
 * fixed subject so no personal or clinical detail reaches a subject line.
 */
import { z } from "zod";
import { isValidTimeZone } from "../../shared/utils/timezone.js";
import {
  button,
  escapeHtml,
  formatWhen,
  layout,
  type RenderedEmail,
} from "./layout.js";

const name = z.string().trim().min(1).max(100);
const link = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), "must be an http(s) URL");
/** A Date, or an ISO 8601 timestamp (job payloads arrive as JSON). */
const instant = z
  .union([z.date(), z.string().datetime({ offset: true })])
  .transform((v) => new Date(v));
const tz = z.string().refine(isValidTimeZone, "must be an IANA time zone");

const templates = {
  "email-verification": {
    subject: "Confirm your email address",
    vars: z
      .object({
        firstName: name,
        verifyUrl: link,
        expiresInHours: z.number().int().positive(),
      })
      .strict(),
    render: (v: {
      firstName: string;
      verifyUrl: string;
      expiresInHours: number;
    }) => ({
      html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>Please confirm your email address to finish setting up your account.</p>
${button("Confirm email", v.verifyUrl)}
<p>This link expires in ${v.expiresInHours} hours and can be used once.</p>`,
      text: `Hello ${v.firstName},

Please confirm your email address to finish setting up your account:
${v.verifyUrl}

This link expires in ${v.expiresInHours} hours and can be used once.`,
    }),
  },
  "password-reset": {
    subject: "Reset your password",
    vars: z
      .object({
        firstName: name,
        resetUrl: link,
        expiresInMinutes: z.number().int().positive(),
      })
      .strict(),
    render: (v: {
      firstName: string;
      resetUrl: string;
      expiresInMinutes: number;
    }) => ({
      html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>We received a request to reset your password.</p>
${button("Reset password", v.resetUrl)}
<p>This link expires in ${v.expiresInMinutes} minutes and can be used once. If you didn't ask for this, no change has been made.</p>`,
      text: `Hello ${v.firstName},

We received a request to reset your password:
${v.resetUrl}

This link expires in ${v.expiresInMinutes} minutes and can be used once. If you didn't ask for this, no change has been made.`,
    }),
  },
  "password-changed": {
    subject: "Your password was changed",
    vars: z.object({ firstName: name, resetUrl: link }).strict(),
    render: (v: { firstName: string; resetUrl: string }) => ({
      html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>The password for your account was just changed, and every device was signed out.</p>
<p>If this wasn't you, reset your password now and contact support.</p>
${button("Reset password", v.resetUrl)}`,
      text: `Hello ${v.firstName},

The password for your account was just changed, and every device was signed out.

If this wasn't you, reset your password now and contact support:
${v.resetUrl}`,
    }),
  },
  "doctor-verification-approved": {
    subject: "Your credentials are verified",
    vars: z.object({ firstName: name, profileUrl: link }).strict(),
    render: (v: { firstName: string; profileUrl: string }) => ({
      html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>Our team reviewed your credentials and approved them. Your profile now shows the verified badge and patients can find and book you.</p>
${button("View your profile", v.profileUrl)}`,
      text: `Hello ${v.firstName},

Our team reviewed your credentials and approved them. Your profile now shows the verified badge and patients can find and book you.

View your profile: ${v.profileUrl}`,
    }),
  },
  "doctor-verification-rejected": {
    subject: "Your verification request needs changes",
    vars: z
      .object({
        firstName: name,
        reason: z.string().trim().min(1).max(1000),
        requestUrl: link,
      })
      .strict(),
    render: (v: { firstName: string; reason: string; requestUrl: string }) => ({
      html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>Our team reviewed your verification request and could not approve it yet. The reviewer wrote:</p>
<blockquote>${escapeHtml(v.reason)}</blockquote>
<p>You can correct the details and submit a new request.</p>
${button("Start a new request", v.requestUrl)}`,
      text: `Hello ${v.firstName},

Our team reviewed your verification request and could not approve it yet. The reviewer wrote:

${v.reason}

You can correct the details and submit a new request: ${v.requestUrl}`,
    }),
  },
  "doctor-verification-revoked": {
    subject: "Your verified badge was removed",
    vars: z
      .object({
        firstName: name,
        reason: z.string().trim().min(1).max(1000),
        requestUrl: link,
      })
      .strict(),
    render: (v: { firstName: string; reason: string; requestUrl: string }) => ({
      html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>The verified badge on your profile was removed, so patients can't find or book you until your credentials are reviewed again.</p>
<blockquote>${escapeHtml(v.reason)}</blockquote>
${button("Submit your credentials", v.requestUrl)}`,
      text: `Hello ${v.firstName},

The verified badge on your profile was removed, so patients can't find or book you until your credentials are reviewed again.

${v.reason}

Submit your credentials: ${v.requestUrl}`,
    }),
  },
  "booking-confirmed": {
    subject: "Your consultation is booked",
    vars: z
      .object({
        firstName: name,
        doctorName: name,
        bookingReference: z.string().min(1).max(64),
        startsAt: instant,
        timeZone: tz,
        manageUrl: link,
      })
      .strict(),
    render: (v: {
      firstName: string;
      doctorName: string;
      bookingReference: string;
      startsAt: Date;
      timeZone: string;
      manageUrl: string;
    }) => {
      const when = formatWhen(v.startsAt, v.timeZone);
      return {
        html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>Your consultation with <strong>${escapeHtml(v.doctorName)}</strong> is confirmed for <strong>${escapeHtml(when)}</strong>.</p>
<p>Booking reference: <strong>${escapeHtml(v.bookingReference)}</strong></p>
${button("View booking", v.manageUrl)}`,
        text: `Hello ${v.firstName},

Your consultation with ${v.doctorName} is confirmed for ${when}.
Booking reference: ${v.bookingReference}

View booking: ${v.manageUrl}`,
      };
    },
  },
  "booking-cancelled": {
    subject: "Your consultation was cancelled",
    vars: z
      .object({
        firstName: name,
        bookingReference: z.string().min(1).max(64),
        startsAt: instant,
        timeZone: tz,
        refundPending: z.boolean(),
      })
      .strict(),
    render: (v: {
      firstName: string;
      bookingReference: string;
      startsAt: Date;
      timeZone: string;
      refundPending: boolean;
    }) => {
      const when = formatWhen(v.startsAt, v.timeZone);
      const refund = v.refundPending
        ? "Your payment will be refunded to the original payment method."
        : "";
      return {
        html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>Your consultation ${escapeHtml(v.bookingReference)} scheduled for ${escapeHtml(when)} was cancelled.</p>
${refund ? `<p>${escapeHtml(refund)}</p>` : ""}`,
        text: `Hello ${v.firstName},

Your consultation ${v.bookingReference} scheduled for ${when} was cancelled.
${refund}`.trimEnd(),
      };
    },
  },
  "booking-rescheduled": {
    subject: "Your consultation was moved",
    vars: z
      .object({
        firstName: name,
        doctorName: name,
        bookingReference: z.string().min(1).max(64),
        startsAt: instant,
        timeZone: tz,
        manageUrl: link,
      })
      .strict(),
    render: (v: {
      firstName: string;
      doctorName: string;
      bookingReference: string;
      startsAt: Date;
      timeZone: string;
      manageUrl: string;
    }) => {
      const when = formatWhen(v.startsAt, v.timeZone);
      return {
        html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>Your consultation ${escapeHtml(v.bookingReference)} with <strong>${escapeHtml(v.doctorName)}</strong> now takes place on <strong>${escapeHtml(when)}</strong>.</p>
${button("View booking", v.manageUrl)}`,
        text: `Hello ${v.firstName},

Your consultation ${v.bookingReference} with ${v.doctorName} now takes place on ${when}.

View booking: ${v.manageUrl}`,
      };
    },
  },
  "payment-receipt": {
    subject: "Payment received",
    vars: z
      .object({
        firstName: name,
        bookingReference: z.string().min(1).max(64),
        /** Fixed-point, e.g. "750.00". */
        amount: z.string().regex(/^\d{1,10}\.\d{2}$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        paidAt: instant,
        timeZone: tz,
        manageUrl: link,
      })
      .strict(),
    render: (v: {
      firstName: string;
      bookingReference: string;
      amount: string;
      currency: string;
      paidAt: Date;
      timeZone: string;
      manageUrl: string;
    }) => {
      const when = formatWhen(v.paidAt, v.timeZone);
      const paid = `${v.currency} ${v.amount}`;
      return {
        html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>We received your payment of <strong>${escapeHtml(paid)}</strong> for consultation ${escapeHtml(v.bookingReference)} on ${escapeHtml(when)}.</p>
<p>Your tax invoice will be ready to download from the booking shortly.</p>
${button("View booking", v.manageUrl)}`,
        text: `Hello ${v.firstName},

We received your payment of ${paid} for consultation ${v.bookingReference} on ${when}.
Your tax invoice will be ready to download from the booking shortly.

View booking: ${v.manageUrl}`,
      };
    },
  },
  "consultation-reminder": {
    subject: "Your consultation is coming up",
    vars: z
      .object({
        firstName: name,
        /** The other party: the doctor for a patient, the patient for a doctor. */
        withName: name,
        startsAt: instant,
        timeZone: tz,
        lead: z.enum(["24h", "1h"]),
        joinUrl: link,
      })
      .strict(),
    render: (v: {
      firstName: string;
      withName: string;
      startsAt: Date;
      timeZone: string;
      lead: "24h" | "1h";
      joinUrl: string;
    }) => {
      const when = formatWhen(v.startsAt, v.timeZone);
      const soon = v.lead === "1h" ? "in about an hour" : "tomorrow";
      return {
        html: `<p>Hello ${escapeHtml(v.firstName)},</p>
<p>Your consultation with <strong>${escapeHtml(v.withName)}</strong> is ${soon}, on <strong>${escapeHtml(when)}</strong>.</p>
<p>You can join from 10 minutes before the start.</p>
${button("Open consultation", v.joinUrl)}`,
        text: `Hello ${v.firstName},

Your consultation with ${v.withName} is ${soon}, on ${when}.
You can join from 10 minutes before the start.

Open consultation: ${v.joinUrl}`,
      };
    },
  },
} as const;

export type EmailTemplateName = keyof typeof templates;
export type EmailVars<T extends EmailTemplateName> = z.input<
  (typeof templates)[T]["vars"]
>;

export const EMAIL_TEMPLATE_NAMES = Object.keys(
  templates,
) as EmailTemplateName[];

/** Renders a template; throws a ZodError if a variable is missing or invalid. */
export function renderEmail<T extends EmailTemplateName>(
  template: T,
  vars: EmailVars<T>,
): RenderedEmail {
  const t = templates[template];
  const parsed = t.vars.parse(vars);
  const body = (t.render as (v: unknown) => { html: string; text: string })(
    parsed,
  );
  return {
    subject: t.subject,
    html: layout(t.subject, body.html),
    text: body.text,
  };
}

/** The fixed subject of a template. */
export function emailSubject(template: EmailTemplateName): string {
  return templates[template].subject;
}
