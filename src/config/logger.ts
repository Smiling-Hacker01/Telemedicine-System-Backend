import pino from "pino";
import { env } from "./environment.js";
import { redactSensitive } from "../shared/security/redact.js";

export const logger = pino({
  level: env.LOG_LEVEL,
  formatters: {
    level: (label) => ({ level: label }),
    // Secrets and PHI are redacted at any depth, not only at the paths below
    // (QA-47). Non-plain objects (errors, requests) pass through unchanged.
    log: (object) => redactSensitive(object),
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  // Fast path for well-known locations; the formatter above covers the rest.
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      'req.headers["x-idempotency-key"]',
      'req.headers["x-amrutam-signature"]',
    ],
    censor: "[REDACTED]",
  },
  transport:
    env.NODE_ENV === "development"
      ? {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "SYS:standard",
            ignore: "pid,hostname",
          },
        }
      : undefined,
});
