import { FastifyRequest, FastifyReply } from "fastify";
import crypto from "crypto";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { UnprocessableEntityError } from "../errors/app-error.js";
import { canonicalJson } from "../utils/canonical-json.js";

/**
 * Fingerprint of an idempotent request: the path plus the canonical (key-order
 * independent) JSON of the validated body. The middleware and
 * `saveIdempotentResponse` must both use this so a replay matches.
 */
export function computeRequestHash(path: string, body: unknown): string {
  const bodyStr =
    body === undefined || body === null ? "" : canonicalJson(body);
  return crypto.createHash("sha256").update(`${path}:${bodyStr}`).digest("hex");
}

export async function idempotencyMiddleware(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  // Only apply to state-modifying HTTP methods
  if (!["POST", "PATCH", "PUT"].includes(request.method)) {
    return;
  }

  const idempotencyKey = request.headers["idempotency-key"] as
    string | undefined;
  if (!idempotencyKey || idempotencyKey.trim().length === 0) {
    return; // Optional unless strictly enforced by specific endpoints
  }

  const cleanKey = idempotencyKey.trim();
  const requestHash = computeRequestHash(request.url, request.body);

  try {
    const existing = await prisma.idempotencyRecord.findUnique({
      where: { key: cleanKey },
    });

    if (existing) {
      if (existing.expiresAt < new Date()) {
        // Expired record, remove and allow re-execution
        await prisma.idempotencyRecord.delete({ where: { key: cleanKey } });
      } else if (existing.requestHash !== requestHash) {
        throw new UnprocessableEntityError(
          "Idempotency key was previously used with a different request payload or endpoint",
        );
      } else {
        // Cache HIT: Replay the identical response
        logger.info(
          { idempotencyKey: cleanKey },
          "Idempotency key hit — replaying cached response",
        );
        reply
          .status(existing.statusCode)
          .header("x-idempotent-replay", "true")
          .header("content-type", "application/json; charset=utf-8")
          .send(existing.responseBody);
        return;
      }
    }
  } catch (err) {
    if (err instanceof UnprocessableEntityError) {
      throw err;
    }
    logger.warn(
      { error: err, idempotencyKey: cleanKey },
      "Idempotency lookup warning",
    );
  }
}

/**
 * Persists an idempotent response after handler execution
 */
export async function saveIdempotentResponse(
  key: string,
  resourcePath: string,
  statusCode: number,
  responseBody: unknown,
  requestBody: unknown,
): Promise<void> {
  try {
    const requestHash = computeRequestHash(resourcePath, requestBody);

    const bodyStr =
      typeof responseBody === "string"
        ? responseBody
        : JSON.stringify(responseBody);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours retention

    await prisma.idempotencyRecord.upsert({
      where: { key },
      update: {
        statusCode,
        responseBody: bodyStr,
        requestHash,
        expiresAt,
      },
      create: {
        key,
        resourcePath,
        statusCode,
        responseBody: bodyStr,
        requestHash,
        expiresAt,
      },
    });
  } catch (err) {
    logger.error({ error: err, key }, "Failed to save idempotent response");
  }
}
