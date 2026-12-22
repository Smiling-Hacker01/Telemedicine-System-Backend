import type { FastifyInstance } from "fastify";
import { createApp } from "../../src/app/create-app.js";

/**
 * Builds a ready Fastify instance for `app.inject()` tests. Jobs it queues
 * are recorded (tests/setup/job-queue.ts, `recordedEmails()`).
 */
export async function buildTestApp(): Promise<FastifyInstance> {
  const app = await createApp();
  await app.ready();
  return app;
}

/** Recursively collects every object key in a JSON value (for leak assertions). */
export function collectKeys(
  value: unknown,
  keys = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      keys.add(k);
      collectKeys(v, keys);
    }
  }
  return keys;
}

/** Matches the AES-256-GCM storage format `iv:authTag:ciphertext` (hex). */
export const CIPHERTEXT_PATTERN = /\b[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+\b/;
