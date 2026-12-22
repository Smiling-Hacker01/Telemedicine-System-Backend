/**
 * Outgoing email. Callers enqueue an `email.send` job; the worker renders
 * the template and hands the message to a Mailer. SMTP in every
 * environment (Mailpit in development), so the delivery path is the same.
 */
import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../../config/environment.js";

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface Mailer {
  /** Resolves with the provider's message id; rejects on any failure. */
  send(message: OutgoingEmail): Promise<{ messageId: string }>;
}

export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;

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

  private readonly from: string;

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

/** Keeps messages in memory (unit tests). */
export class MemoryMailer implements Mailer {
  readonly sent: OutgoingEmail[] = [];

  async send(message: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(message);
    return { messageId: `memory-${this.sent.length}` };
  }
}
