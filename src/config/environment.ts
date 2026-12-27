import { z } from "zod";
import dotenv from "dotenv";
import { isValidTimeZone } from "../shared/utils/timezone.js";
import { parseMailbox } from "../shared/utils/mailbox.js";
import path from "path";

// Load corresponding .env file based on NODE_ENV
const nodeEnv = process.env.NODE_ENV || "development";
if (nodeEnv === "test") {
  dotenv.config({ path: path.resolve(process.cwd(), ".env.test") });
} else {
  dotenv.config({ path: path.resolve(process.cwd(), ".env") });
}

/** `true`/`false` from the environment (z.coerce.boolean would read "false" as true). */
const flag = (fallback: boolean) =>
  z
    .enum(["true", "false"])
    .default(fallback ? "true" : "false")
    .transform((v) => v === "true");

/** 0 to 100, at most 2 decimals. */
const percent = z.coerce
  .number()
  .min(0)
  .max(100)
  .refine(
    (v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6,
    "must have at most 2 decimal places",
  );

/** A duration like `30s`, `15m`, `12h` or `7d`. */
const duration = z
  .string()
  .regex(/^\d+[smhd]$/, "must be a duration such as 15m, 12h or 7d");

function isLoopbackUrl(url: string): boolean {
  const { hostname } = new URL(url);
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

export function durationToSeconds(value: string): number {
  const amount = Number(value.slice(0, -1));
  const unit = value.slice(-1);
  const factor =
    unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86_400;
  return amount * factor;
}

const environmentSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  // Database
  DATABASE_URL: z.string().url(),
  // Prisma's pool size (`connection_limit`). Prisma has no minimum pool
  // setting, so there is no DATABASE_POOL_MIN.
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(500).default(50),

  // Redis
  REDIS_URL: z.string().url(),
  // Prepended to every Redis key by the client (ioredis keyPrefix).
  REDIS_KEY_PREFIX: z.string().max(64).default("divish:"),
  // TTL of cached read models (search results).
  CACHE_DEFAULT_TTL_SEC: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(300),

  // Interprets local dates and hours when a request gives no time zone.
  DEFAULT_TIMEZONE: z
    .string()
    .default("Asia/Kolkata")
    .refine(isValidTimeZone, "DEFAULT_TIMEZONE must be an IANA time zone"),

  // Authentication & Security
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  // Signs short-lived MFA challenge tickets; must differ from the access secret.
  JWT_MFA_SECRET: z
    .string()
    .min(32, "JWT_MFA_SECRET must be at least 32 characters"),
  JWT_ACCESS_EXPIRY: duration.default("15m"),
  // Refresh tokens are opaque random strings stored as SHA-256 hashes.
  JWT_REFRESH_EXPIRY: duration.default("7d"),
  // How long a user's auth state (active, role, token version) is cached.
  AUTH_STATE_CACHE_TTL_SEC: z.coerce.number().int().min(0).max(300).default(30),
  PASSWORD_SALT_ROUNDS: z.coerce.number().default(12),

  // MFA
  MFA_APP_NAME: z.string().default("Divish Telemedicine"),
  MFA_ENCRYPTION_KEY: z
    .string()
    .length(64, "MFA_ENCRYPTION_KEY must be a 64-char hex string (32 bytes)"),

  // PHI & Prescription Encryption (AES-256-GCM)
  DATA_ENCRYPTION_KEY: z
    .string()
    .length(64, "DATA_ENCRYPTION_KEY must be a 64-char hex string (32 bytes)"),
  // Prescription signatures (HMAC-SHA256). Deliberately not the encryption key:
  // a leaked signing key must not expose PHI and the reverse.
  PRESCRIPTION_SIGNING_KEY: z
    .string()
    .min(32, "PRESCRIPTION_SIGNING_KEY must be at least 32 characters"),

  // Rate Limiting
  RATE_LIMIT_MAX_PER_MINUTE: z.coerce.number().default(120),
  AUTH_RATE_LIMIT_MAX_PER_MINUTE: z.coerce.number().default(10),

  // Bookings
  // An unpaid booking holds its slot for this long, then it is cancelled.
  PAYMENT_HOLD_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  // How often the in-process maintenance job runs (0 disables it).
  BOOKING_MAINTENANCE_INTERVAL_SEC: z.coerce
    .number()
    .int()
    .min(0)
    .max(3600)
    .default(60),

  // Payment Webhook
  PAYMENT_WEBHOOK_SECRET: z.string().min(32),
  // `mock` takes no real money (development, tests); `razorpay` needs its keys.
  PAYMENT_PROVIDER: z.enum(["mock", "razorpay"]).default("mock"),
  RAZORPAY_KEY_ID: z.string().min(8).optional(),
  RAZORPAY_KEY_SECRET: z.string().min(16).optional(),
  // Set in the Razorpay dashboard next to the webhook URL.
  RAZORPAY_WEBHOOK_SECRET: z
    .string()
    .min(16, "RAZORPAY_WEBHOOK_SECRET must be at least 16 characters")
    .optional(),
  RAZORPAY_API_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, ""))
    .default("https://api.razorpay.com/v1"),

  // The platform's share of what a patient pays; the doctor gets the rest.
  PLATFORM_FEE_PERCENT: percent.default(20),

  // Printed on invoices. Prices include GST; at 0 the service is exempt.
  INVOICE_SELLER_NAME: z
    .string()
    .min(2)
    .max(200)
    .default("Divish Telemedicine"),
  INVOICE_SELLER_ADDRESS: z.string().max(500).optional(),
  INVOICE_GSTIN: z
    .string()
    .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, "must be a GSTIN")
    .optional(),
  INVOICE_SAC_CODE: z
    .string()
    .regex(/^\d{4,8}$/)
    .default("999312"),
  INVOICE_GST_PERCENT: percent.default(0),

  // In-app notifications older than this are deleted (Phase 13).
  NOTIFICATION_RETENTION_DAYS: z.coerce
    .number()
    .int()
    .min(30)
    .max(3650)
    .default(180),
  // How far a webhook timestamp may be from now before it is refused (replay window).
  PAYMENT_WEBHOOK_TOLERANCE_SEC: z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .default(300),

  // CORS
  CORS_ORIGIN: z.string().default("*"),

  // Background jobs (BullMQ, run by src/worker.ts)
  JOB_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  // Attempts before a job is moved to the dead-letter queue.
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),

  // Email. "smtp": any SMTP server (Mailpit in development). "brevo":
  // Brevo's transactional email API over https.
  EMAIL_PROVIDER: z.enum(["smtp", "brevo"]).default("smtp"),
  BREVO_API_KEY: z.string().min(1).optional(),
  BREVO_API_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, ""))
    .default("https://api.brevo.com/v3"),
  SMTP_HOST: z.string().min(1).default("localhost"),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(1025),
  // true: TLS from the first byte (port 465). false: STARTTLS when offered.
  SMTP_SECURE: flag(false),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  MAIL_FROM: z
    .string()
    .min(3)
    .default("Divish Telemedicine <no-reply@divish.local>"),

  // Links in emails (verify email, reset password) point at this web app.
  APP_PUBLIC_URL: z
    .string()
    .url()
    .refine((u) => /^https?:\/\//i.test(u), "must be an http(s) URL")
    .transform((u) => u.replace(/\/+$/, ""))
    .default("http://localhost:3001"),
  // Where this API is reachable from outside: the QR code on a prescription
  // points at its verification endpoint.
  API_PUBLIC_URL: z
    .string()
    .url()
    .refine((u) => /^https?:\/\//i.test(u), "must be an http(s) URL")
    .transform((u) => u.replace(/\/+$/, ""))
    .default("http://localhost:3000"),
  // Lifetimes of the single-use tokens sent by email (Phase 9).
  EMAIL_VERIFICATION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(168)
    .default(24),
  PASSWORD_RESET_TTL_MIN: z.coerce.number().int().min(5).max(120).default(30),

  // SMS. Only the development adapter (a Redis outbox) exists until a
  // provider account is set up.
  SMS_PROVIDER: z.enum(["dev"]).default("dev"),
  SMS_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(100).default(5),

  // Object storage (S3 or any S3-compatible store; SeaweedFS in development)
  S3_ENDPOINT: z.string().url().optional(),
  // The endpoint browsers use, when it differs from S3_ENDPOINT (e.g. a
  // container hostname inside Docker). Presigned URLs are built for it.
  S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().min(1).default("ap-south-1"),
  S3_BUCKET: z.string().min(3).max(63).default("divish-files"),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: flag(false),
  // Lifetimes of presigned upload and download URLs.
  FILE_UPLOAD_URL_TTL_SEC: z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .default(300),
  FILE_DOWNLOAD_URL_TTL_SEC: z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .default(300),
  // An upload not completed within this time is deleted by the worker.
  FILE_PENDING_TTL_MIN: z.coerce.number().int().min(5).max(1440).default(60),

  // Video and audio calls (LiveKit). LIVEKIT_URL is where the API reaches the
  // server; LIVEKIT_PUBLIC_URL is what browsers and apps connect to.
  LIVEKIT_URL: z
    .string()
    .url()
    .refine((u) => /^https?:\/\//i.test(u), "must be an http(s) URL"),
  LIVEKIT_PUBLIC_URL: z
    .string()
    .url()
    .refine((u) => /^wss?:\/\//i.test(u), "must be a ws(s) URL"),
  LIVEKIT_API_KEY: z.string().min(3),
  // Signs room tokens and checks LiveKit's webhooks.
  LIVEKIT_API_SECRET: z
    .string()
    .min(32, "LIVEKIT_API_SECRET must be at least 32 characters"),

  // Error tracking (Sentry). Off unless a DSN is set.
  SENTRY_DSN: z.string().url().optional(),
  SENTRY_ENVIRONMENT: z.string().min(1).optional(),

  // Observability
  // Bearer token Prometheus must send to GET /metrics. Unset: /metrics is
  // open outside production and disabled (404) in production (QA-48).
  METRICS_TOKEN: z
    .string()
    .min(32, "METRICS_TOKEN must be at least 32 characters")
    .optional(),
  // Serve the Swagger UI and /docs/json. Default: on, except in production.
  ENABLE_API_DOCS: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
});

/** Secrets that must all be different: reusing one widens the blast radius of a leak. */
const DISTINCT_SECRETS = [
  "JWT_ACCESS_SECRET",
  "JWT_MFA_SECRET",
  "MFA_ENCRYPTION_KEY",
  "DATA_ENCRYPTION_KEY",
  "PRESCRIPTION_SIGNING_KEY",
  "PAYMENT_WEBHOOK_SECRET",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "METRICS_TOKEN",
  "LIVEKIT_API_SECRET",
  "BREVO_API_KEY",
] as const;

export const refinedEnvironmentSchema = environmentSchema.superRefine(
  (e, ctx) => {
    const seen = new Map<string, string>();
    for (const name of DISTINCT_SECRETS) {
      const value = e[name];
      if (value === undefined) continue;
      const earlier = seen.get(value);
      if (earlier) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: `${name} must differ from ${earlier}`,
        });
      } else {
        seen.set(value, name);
      }
    }
    // Email links carry single-use credentials, a scanned prescription must
    // not be answered by someone in between, and Razorpay gets our key.
    for (const name of [
      "APP_PUBLIC_URL",
      "API_PUBLIC_URL",
      "RAZORPAY_API_URL",
      "BREVO_API_URL",
    ] as const) {
      if (e.NODE_ENV === "production" && !e[name].startsWith("https://")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: `${name} must use https in production`,
        });
      }
    }
    if (e.PAYMENT_PROVIDER === "razorpay") {
      for (const name of [
        "RAZORPAY_KEY_ID",
        "RAZORPAY_KEY_SECRET",
        "RAZORPAY_WEBHOOK_SECRET",
      ] as const) {
        if (!e[name]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `${name} is required when PAYMENT_PROVIDER is razorpay`,
          });
        }
      }
    }
    if (e.EMAIL_PROVIDER === "brevo" && !e.BREVO_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["BREVO_API_KEY"],
        message: "BREVO_API_KEY is required when EMAIL_PROVIDER is brevo",
      });
    }
    // Brevo takes the sender as an address and a name, not one header line.
    if (e.EMAIL_PROVIDER === "brevo" && !parseMailbox(e.MAIL_FROM)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MAIL_FROM"],
        message:
          'MAIL_FROM must be "Name <address>" or an address when EMAIL_PROVIDER is brevo',
      });
    }
    // Charging GST without a registration number on the invoice is not legal.
    if (e.INVOICE_GST_PERCENT > 0 && !e.INVOICE_GSTIN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["INVOICE_GSTIN"],
        message: "INVOICE_GSTIN is required when INVOICE_GST_PERCENT is not 0",
      });
    }
    // Calls carry health data and a bearer token: encrypted, except on a
    // machine talking to itself.
    if (
      e.NODE_ENV === "production" &&
      !e.LIVEKIT_PUBLIC_URL.toLowerCase().startsWith("wss://") &&
      !isLoopbackUrl(e.LIVEKIT_PUBLIC_URL)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["LIVEKIT_PUBLIC_URL"],
        message: "LIVEKIT_PUBLIC_URL must use wss in production",
      });
    }
  },
);

export type Environment = z.infer<typeof environmentSchema>;

function validateEnv(): Environment {
  const result = refinedEnvironmentSchema.safeParse(process.env);
  if (!result.success) {
    const errorDetails = result.error.issues
      .map((err) => `${err.path.join(".")}: ${err.message}`)
      .join("\n");
    console.error("CRITICAL: Environment validation failure:\n" + errorDetails);
    throw new Error(`Environment validation failed:\n${errorDetails}`);
  }
  return result.data;
}

export const env = validateEnv();
