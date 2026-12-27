/**
 * Outgoing email. Callers enqueue an `email.send` job; the worker renders
 * the template and hands the message to a Mailer: SMTP (Mailpit in
 * development, any relay elsewhere) or Brevo's transactional email API.
 */
import nodemailer, { type Transporter } from "nodemailer";
import { z } from "zod";
import { env } from "../../config/environment.js";
import { parseMailbox, type Mailbox } from "../../shared/utils/mailbox.js";

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface Mailer {
  /**
   * Resolves with the provider's message id. Rejects with EmailRejectedError
   * when sending this message again cannot succeed, and with any other error
   * when a later attempt might.
   */
  send(message: OutgoingEmail): Promise<{ messageId: string }>;
  /** Releases connections; the mailer is not used afterwards. */
  close?(): void;
}

/** The provider refused this message; retrying it will not help. */
export class EmailRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailRejectedError";
  }
}

export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  private readonly from: string;

  constructor(
    options = {
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      user: env.SMTP_USER,
      password: env.SMTP_PASSWORD,
      from: env.MAIL_FROM,
    },
  ) {
    this.from = options.from;
    this.transport = nodemailer.createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      auth:
        options.user && options.password
          ? { user: options.user, pass: options.password }
          : undefined,
      // Fail fast; the job is retried with backoff.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }

  async send(message: OutgoingEmail): Promise<{ messageId: string }> {
    const info = await this.transport.sendMail({
      from: this.from,
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text,
    });
    return { messageId: String(info.messageId) };
  }

  close(): void {
    this.transport.close();
  }
}

export interface BrevoSettings {
  apiUrl: string;
  apiKey: string;
  from: string;
  timeoutMs?: number;
}

const BREVO_TIMEOUT_MS = 15_000;

/**
 * Brevo answers these when the account or the moment is the problem (a
 * wrong or blocked key, no credits left, too many requests, an outage), not
 * this message: the job is retried with backoff.
 */
const BREVO_RETRYABLE = new Set([401, 402, 403, 408, 409, 425, 429]);

const brevoAccepted = z.object({ messageId: z.string().min(1).max(500) });
const brevoError = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
});

/** Brevo's transactional email API: POST /smtp/email with the account's API key. */
export class BrevoMailer implements Mailer {
  private readonly sender: Mailbox;

  constructor(
    private readonly settings: BrevoSettings = {
      apiUrl: env.BREVO_API_URL,
      apiKey: env.BREVO_API_KEY ?? "",
      from: env.MAIL_FROM,
    },
  ) {
    if (!settings.apiKey) throw new Error("BREVO_API_KEY is not set");
    const sender = parseMailbox(settings.from);
    if (!sender)
      throw new Error(`MAIL_FROM is not an address: ${settings.from}`);
    this.sender = sender;
  }

  async send(message: OutgoingEmail): Promise<{ messageId: string }> {
    const { apiUrl, apiKey, timeoutMs } = this.settings;
    let status: number;
    let json: unknown;
    try {
      const res = await fetch(`${apiUrl}/smtp/email`, {
        method: "POST",
        headers: {
          "api-key": apiKey,
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sender: this.sender,
          to: [{ email: message.to }],
          subject: message.subject,
          htmlContent: message.html,
          textContent: message.text,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs ?? BREVO_TIMEOUT_MS),
      });
      status = res.status;
      json = await res.json().catch(() => undefined);
    } catch (err) {
      throw new Error("Brevo could not be reached", { cause: err });
    }
    if (status >= 200 && status < 300) {
      const accepted = brevoAccepted.safeParse(json);
      if (accepted.success) return { messageId: accepted.data.messageId };
      // Accepted, but without the id we expect: sending again would
      // deliver the message twice.
      return { messageId: `brevo-${status}` };
    }
    const error = brevoError.safeParse(json);
    const detail = error.success
      ? [error.data.code, error.data.message?.slice(0, 300)]
          .filter(Boolean)
          .join(": ")
      : "";
    const why = `Brevo answered ${status}${detail ? ` (${detail})` : ""}`;
    if (status >= 500 || BREVO_RETRYABLE.has(status)) throw new Error(why);
    throw new EmailRejectedError(why);
  }
}

/** The mailer EMAIL_PROVIDER names. */
export function createMailer(): Mailer {
  return env.EMAIL_PROVIDER === "brevo" ? new BrevoMailer() : new SmtpMailer();
}

/** Keeps messages in memory (unit tests). */
export class MemoryMailer implements Mailer {
  readonly sent: OutgoingEmail[] = [];

  async send(message: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(message);
    return { messageId: `memory-${this.sent.length}` };
  }
}
