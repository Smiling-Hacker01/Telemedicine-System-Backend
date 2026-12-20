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
