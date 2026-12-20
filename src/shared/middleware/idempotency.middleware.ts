import type { FastifyReply, FastifyRequest } from "fastify";
import crypto from "crypto";
import { IdempotencyStatus } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import {
  IdempotencyInProgressError,
  UnprocessableEntityError,
  ValidationError,
} from "../errors/app-error.js";
import { canonicalJson } from "../utils/canonical-json.js";

/** How long a completed response is replayed. */
export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * A reservation older than this is treated as abandoned (the process died
 * mid-request) and may be taken over by a retry.
 */
export const IDEMPOTENCY_STALE_MS = 60 * 1000;

/** Visible ASCII, no spaces; generous enough for UUIDs and ULIDs. */
const KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

declare module "fastify" {
  interface FastifyRequest {
    /** Set when this request owns an idempotency reservation. */
    idempotencyRecordId?: string;
  }
}

/**
 * Fingerprint of an idempotent request: the path plus the canonical (key-order
 * independent) JSON of the validated body.
 */
export function computeRequestHash(path: string, body: unknown): string {
  const bodyStr =
    body === undefined || body === null ? "" : canonicalJson(body);
  return crypto.createHash("sha256").update(`${path}:${bodyStr}`).digest("hex");
}

function readKey(request: FastifyRequest): string | undefined {
  const raw = request.headers["idempotency-key"];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    throw new ValidationError("Send exactly one Idempotency-Key header");
  }
  const key = raw.trim();
  if (key.length === 0) return undefined;
  if (!KEY_PATTERN.test(key)) {
    throw new ValidationError(
      "Idempotency-Key must be 1-255 visible ASCII characters",
    );
  }
  return key;
}

/**
 * preHandler for state-changing routes; runs after authentication.
 *
 * Keys belong to the user who sent them (QA-16). The key is reserved
 * (IN_PROGRESS) *before* the handler runs, so parallel duplicates cannot both
 * execute (QA-17a): one runs, the others get 409 IDEMPOTENCY_IN_PROGRESS, and
 * later retries get the stored response. An expired key is free for reuse
 * (QA-17b). `idempotencyOnSend` completes or releases the reservation.
 */
export async function idempotencyMiddleware(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (!["POST", "PATCH", "PUT"].includes(request.method)) return;
  const key = readKey(request);
  if (!key) return;
  const userId = request.user?.userId;
  if (!userId) return; // only meaningful on authenticated routes

  const path = request.url;
  const requestHash = computeRequestHash(path, request.body);

  for (let attempt = 0; attempt < 3; attempt++) {
    const now = new Date();
    // ON CONFLICT DO NOTHING rather than catching a unique violation: a
    // replay is the normal case and must not be logged as a database error.
    const reserved = await prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO idempotency_records
        (id, "userId", key, "resourcePath", "requestHash", status, "createdAt", "expiresAt")
      VALUES (
        ${crypto.randomUUID()}::uuid, ${userId}::uuid, ${key}, ${path.slice(0, 255)},
        ${requestHash}, 'IN_PROGRESS'::"IdempotencyStatus", ${now}::timestamptz,
        ${new Date(now.getTime() + IDEMPOTENCY_RETENTION_MS)}::timestamptz
      )
      ON CONFLICT ("userId", key) DO NOTHING
      RETURNING id`;
    if (reserved[0]) {
      request.idempotencyRecordId = reserved[0].id;
      return;
    }

    const existing = await prisma.idempotencyRecord.findUnique({
      where: { userId_key: { userId, key } },
    });
    if (!existing) continue; // released between our insert and read

    if (existing.expiresAt.getTime() <= now.getTime()) {
      await prisma.idempotencyRecord.deleteMany({ where: { id: existing.id } });
      continue;
    }

    if (existing.requestHash !== requestHash) {
      throw new UnprocessableEntityError(
        "Idempotency key was previously used with a different request payload or endpoint",
      );
    }

    if (existing.status === IdempotencyStatus.COMPLETED) {
      logger.info(
        { idempotencyKey: key, userId },
        "Idempotency key hit — replaying stored response",
      );
      return reply
        .status(existing.statusCode ?? 200)
        .header("x-idempotent-replay", "true")
        .header("content-type", "application/json; charset=utf-8")
        .send(existing.responseBody ?? "");
    }

    // IN_PROGRESS: take over only an abandoned reservation, atomically.
    if (now.getTime() - existing.createdAt.getTime() > IDEMPOTENCY_STALE_MS) {
      const { count } = await prisma.idempotencyRecord.updateMany({
        where: {
          id: existing.id,
          status: IdempotencyStatus.IN_PROGRESS,
          createdAt: existing.createdAt,
        },
        data: { createdAt: now },
      });
      if (count === 1) {
        request.idempotencyRecordId = existing.id;
        return;
      }
    }
    throw new IdempotencyInProgressError();
  }

  // Only reachable if the record keeps vanishing under us.
  throw new IdempotencyInProgressError();
}

/**
 * Global onSend hook: stores a 2xx response for replay, or releases the
 * reservation so the client can retry after an error.
 */
export async function idempotencyOnSend(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): Promise<unknown> {
  const id = request.idempotencyRecordId;
  if (!id) return payload;
  request.idempotencyRecordId = undefined;

  const body =
    typeof payload === "string"
      ? payload
      : Buffer.isBuffer(payload)
        ? payload.toString("utf8")
        : undefined;
  const ok = reply.statusCode >= 200 && reply.statusCode < 300;

  try {
    if (ok && body !== undefined) {
      await prisma.idempotencyRecord.update({
        where: { id },
        data: {
          status: IdempotencyStatus.COMPLETED,
          statusCode: reply.statusCode,
          responseBody: body,
        },
      });
    } else {
      await prisma.idempotencyRecord.deleteMany({ where: { id } });
    }
  } catch (err) {
    // The response itself succeeded; a lost record only means a retry is
    // treated as new (after IDEMPOTENCY_STALE_MS) rather than replayed.
    logger.error(
      { err, idempotencyRecordId: id },
      "Failed to finalise idempotency record",
    );
  }
  return payload;
}

/** Deletes records past their retention. Returns how many were removed. */
export async function purgeExpiredIdempotencyRecords(
  now = new Date(),
): Promise<number> {
  const { count } = await prisma.idempotencyRecord.deleteMany({
    where: { expiresAt: { lt: now } },
  });
  return count;
}
