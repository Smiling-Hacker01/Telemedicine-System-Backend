/**
 * Error reporting to Sentry (Phase 8). Off unless `SENTRY_DSN` is set.
 *
 * Only server faults are reported: 5xx responses and jobs that gave up.
 * Nothing that identifies a patient leaves the service: no request bodies,
 * query strings, cookies or headers with credentials; the user is reported
 * by id only; and every event passes through `scrubEvent` before it is sent.
 */
import * as Sentry from "@sentry/node";
import type { ErrorEvent, EventHint } from "@sentry/node";
import { env } from "../../config/environment.js";
import { logger } from "../../config/logger.js";
import { redactSensitive } from "../../shared/security/redact.js";

/** Request headers worth keeping on an event; everything else is dropped. */
const KEPT_HEADERS = new Set([
  "user-agent",
  "content-type",
  "x-correlation-id",
]);

const MAX_MESSAGE = 500;

function stripQuery(url: string): string {
  const i = url.indexOf("?");
  return i === -1 ? url : url.slice(0, i);
}

/**
 * Prisma validation errors print the whole call, arguments included, so a
 * database error message can carry PHI. Keep the first line only.
 */
function scrubMessage(message: string | undefined): string | undefined {
  if (!message) return message;
  const first = message.split("\n", 1)[0]!.trim();
  return first.length > MAX_MESSAGE ? `${first.slice(0, MAX_MESSAGE)}…` : first;
}

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    const { headers, url, method } = event.request;
    event.request = {
      method,
      url: url ? stripQuery(url) : undefined,
      headers: headers
        ? Object.fromEntries(
            Object.entries(headers).filter(([k]) =>
              KEPT_HEADERS.has(k.toLowerCase()),
            ),
          )
        : undefined,
    };
  }
  if (event.user) {
    event.user =
      event.user.id !== undefined ? { id: event.user.id } : undefined;
  }
  if (event.extra) event.extra = redactSensitive(event.extra);
  if (event.contexts) event.contexts = redactSensitive(event.contexts);
  if (event.message) event.message = scrubMessage(event.message);
  for (const value of event.exception?.values ?? []) {
    value.value = scrubMessage(value.value);
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((b) => ({
      ...b,
      message: scrubMessage(b.message),
      data: b.data ? redactSensitive(b.data) : undefined,
    }));
  }
  return event;
}

export interface SentrySettings {
  dsn?: string;
  environment: string;
  release?: string;
}

let enabled = false;

export function initSentry(
  settings: SentrySettings = {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    release: process.env.npm_package_version,
  },
): boolean {
  if (!settings.dsn) return false;
  Sentry.init({
    dsn: settings.dsn,
    environment: settings.environment,
    release: settings.release,
    sendDefaultPii: false,
    // Errors only: no tracing, no auto-instrumentation that would attach
    // request data on its own.
    defaultIntegrations: false,
    integrations: [
      Sentry.dedupeIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.functionToStringIntegration(),
      Sentry.nodeContextIntegration(),
      Sentry.onUncaughtExceptionIntegration(),
      Sentry.onUnhandledRejectionIntegration(),
    ],
    beforeSend: (event: ErrorEvent, _hint: EventHint) => scrubEvent(event),
    beforeBreadcrumb: (b) => ({
      ...b,
      message: scrubMessage(b.message),
      data: b.data ? redactSensitive(b.data) : undefined,
    }),
  });
  enabled = true;
  logger.info(
    { environment: settings.environment },
    "Sentry error reporting enabled",
  );
  return true;
}

export interface ErrorContext {
  correlationId?: string;
  /** Route pattern (never the raw URL). */
  route?: string;
  method?: string;
  userId?: string;
  job?: string;
  jobId?: string;
}

export function captureError(err: unknown, context: ErrorContext = {}): void {
  if (!enabled) return;
  try {
    Sentry.withScope((scope) => {
      if (context.userId) scope.setUser({ id: context.userId });
      for (const key of [
        "correlationId",
        "route",
        "method",
        "job",
        "jobId",
      ] as const) {
        if (context[key]) scope.setTag(key, context[key]);
      }
      Sentry.captureException(err);
    });
  } catch (reportErr) {
    logger.warn({ err: reportErr }, "Could not report an error to Sentry");
  }
}

/** Sends queued events before the process exits. */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!enabled) return;
  await Sentry.close(timeoutMs).catch(() => undefined);
  enabled = false;
}
