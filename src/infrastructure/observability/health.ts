import crypto from "crypto";
import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { checkDatabaseHealth } from "../../config/database.js";
import { checkRedisHealth } from "../../config/redis.js";
import { env } from "../../config/environment.js";
import { UnauthorizedError } from "../../shared/errors/app-error.js";
import { metricsAccess, prometheusRegistry } from "./metrics.js";

/** Constant-time check of an `Authorization: Bearer <token>` header. */
export function hasBearerToken(
  header: string | undefined,
  token: string,
): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const given = crypto.createHash("sha256").update(header.slice(7)).digest();
  const expected = crypto.createHash("sha256").update(token).digest();
  return crypto.timingSafeEqual(given, expected);
}

const tags = ["Health"];

const livenessSchema = z.object({
  status: z.literal("UP"),
  uptimeSeconds: z.number(),
  timestamp: z.string(),
});

const dependency = z.enum(["HEALTHY", "UNHEALTHY"]);
const readinessSchema = z.object({
  status: z.enum(["READY", "DEGRADED"]),
  timestamp: z.string(),
  dependencies: z.object({ database: dependency, redis: dependency }),
});

export async function registerHealthAndMetricsRoutes(app: FastifyInstance) {
  // Liveness Probe
  app.get(
    "/healthz",
    { schema: { tags, response: { 200: livenessSchema } } },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply.status(200).send({
        status: "UP",
        uptimeSeconds: process.uptime(),
        timestamp: new Date().toISOString(),
      });
    },
  );

  // Readiness Probe
  app.get(
    "/readyz",
    {
      schema: {
        tags,
        response: { 200: readinessSchema, 503: readinessSchema },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const [dbHealthy, redisHealthy] = await Promise.all([
        checkDatabaseHealth(),
        checkRedisHealth(),
      ]);

      const isReady = dbHealthy && redisHealthy;
      const statusCode = isReady ? 200 : 503;

      return reply.status(statusCode).send({
        status: isReady ? "READY" : "DEGRADED",
        timestamp: new Date().toISOString(),
        dependencies: {
          database: dbHealthy ? "HEALTHY" : "UNHEALTHY",
          redis: redisHealthy ? "HEALTHY" : "UNHEALTHY",
        },
      });
    },
  );

  // Prometheus scrape endpoint (QA-48). Always registered, so the route
  // table and API document do not depend on configuration.
  app.get("/metrics", async (request: FastifyRequest, reply: FastifyReply) => {
    const access = metricsAccess(env);
    if (access === "disabled") {
      return reply.callNotFound();
    }
    if (
      access === "token" &&
      !hasBearerToken(request.headers.authorization, env.METRICS_TOKEN!)
    ) {
      reply.header("www-authenticate", 'Bearer realm="metrics"');
      throw new UnauthorizedError("A valid metrics bearer token is required");
    }
    const metrics = await prometheusRegistry.metrics();
    return reply
      .header("content-type", prometheusRegistry.contentType)
      .status(200)
      .send(metrics);
  });
}
