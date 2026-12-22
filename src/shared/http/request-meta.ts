import type { FastifyRequest } from "fastify";

/** Who made a request, for audit rows. */
export interface RequestMeta {
  ipAddress?: string;
  userAgent?: string;
  correlationId?: string;
}

export function requestMeta(request: FastifyRequest): RequestMeta {
  return {
    ipAddress: request.ip,
    userAgent: request.headers["user-agent"],
    correlationId: request.correlationId,
  };
}
