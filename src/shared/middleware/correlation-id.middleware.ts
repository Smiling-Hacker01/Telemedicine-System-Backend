import { FastifyRequest, FastifyReply } from "fastify";
import { v4 as uuidv4 } from "uuid";

/**
 * A caller-supplied correlation ID is reused only when it is short and made of
 * safe characters; it is echoed in a response header and written to logs.
 */
const SAFE_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export async function correlationIdMiddleware(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const supplied = request.headers["x-correlation-id"];
  const candidate = typeof supplied === "string" ? supplied.trim() : "";
  const correlationId = SAFE_CORRELATION_ID.test(candidate)
    ? candidate
    : uuidv4();

  request.correlationId = correlationId;
  reply.header("x-correlation-id", correlationId);
}
