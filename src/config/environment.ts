import { z } from "zod";
import dotenv from "dotenv";
import { isValidTimeZone } from "../shared/utils/timezone.js";
import path from "path";

// Load corresponding .env file based on NODE_ENV
const nodeEnv = process.env.NODE_ENV || "development";
if (nodeEnv === "test") {
  dotenv.config({ path: path.resolve(process.cwd(), ".env.test") });
} else {
  dotenv.config({ path: path.resolve(process.cwd(), ".env") });
}

/** A duration like `30s`, `15m`, `12h` or `7d`. */
const duration = z
  .string()
  .regex(/^\d+[smhd]$/, "must be a duration such as 15m, 12h or 7d");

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
  REDIS_KEY_PREFIX: z.string().max(64).default("amrutam:"),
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
  MFA_APP_NAME: z.string().default("Amrutam Telemedicine"),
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
  // Only the mock adapter exists until the Razorpay adapter (Phase 12).
  PAYMENT_PROVIDER: z.enum(["mock"]).default("mock"),
  // How far a webhook timestamp may be from now before it is refused (replay window).
  PAYMENT_WEBHOOK_TOLERANCE_SEC: z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .default(300),

  // CORS
  CORS_ORIGIN: z.string().default("*"),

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
  "METRICS_TOKEN",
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
  },
);

export type Environment = z.infer<typeof environmentSchema>;

function validateEnv(): Environment {
  const result = refinedEnvironmentSchema.safeParse(process.env);
  if (!result.success) {
    const errorDetails = result.error.errors
      .map((err) => `${err.path.join(".")}: ${err.message}`)
      .join("\n");
    console.error("CRITICAL: Environment validation failure:\n" + errorDetails);
    throw new Error(`Environment validation failed:\n${errorDetails}`);
  }
  return result.data;
}

export const env = validateEnv();
