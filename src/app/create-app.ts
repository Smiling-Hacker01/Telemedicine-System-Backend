import fastify, {
  FastifyInstance,
  FastifyRequest,
  FastifyReply,
} from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { env } from "../config/environment.js";
import { correlationIdMiddleware } from "../shared/middleware/correlation-id.middleware.js";
import {
  serializerCompiler,
  validatorCompiler,
  createJsonSchemaTransform,
  createJsonSchemaTransformObject,
} from "fastify-type-provider-zod";
import { errorHandler, notFoundHandler } from "./error-handler.js";
import { registerRoutes } from "./register-routes.js";
import {
  httpRequestDurationHistogram,
  routeLabel,
} from "../infrastructure/observability/metrics.js";
import {
  apiSchemaRegistry,
  pruneUnusedComponents,
  zodToJsonConfig,
} from "./api-components.js";
import { idempotencyOnSend } from "../shared/middleware/idempotency.middleware.js";

/** One registered route, recorded for introspection (tests, docs tooling). */
export interface RouteTableEntry {
  method: string;
  url: string;
  /** Status codes with a declared response schema (Phase 5: every API route). */
  responseSchemas: string[];
  /** Request parts with a declared schema: params, querystring, body, headers. */
  requestSchemas: string[];
}

declare module "fastify" {
  interface FastifyInstance {
    routeTable: RouteTableEntry[];
  }
}

export async function createApp(): Promise<FastifyInstance> {
  const app = fastify({
    trustProxy: true,
    // Router-level failures (over-long or malformed path params) bypass the
    // error handler by default; route them through it so they are RFC 7807 too.
    frameworkErrors: async (error, request, reply) => {
      await correlationIdMiddleware(request, reply);
      return errorHandler(error, request, reply);
    },
  });

  // Record every route as it is registered (HEAD/OPTIONS are implicit).
  const routeTable: RouteTableEntry[] = [];
  app.decorate("routeTable", routeTable);
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === "HEAD" || method === "OPTIONS") continue;
      const schema = (route.schema ?? {}) as Record<string, unknown>;
      routeTable.push({
        method,
        url: route.url,
        responseSchemas: Object.keys(
          (schema.response as object | undefined) ?? {},
        ),
        requestSchemas: ["params", "querystring", "body", "headers"].filter(
          (part) => schema[part] !== undefined,
        ),
      });
    }
  });

  // Zod route schemas: validate requests and serialize responses
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // 1. Correlation ID
  app.addHook("onRequest", correlationIdMiddleware);

  // Completes or releases idempotency reservations (see idempotencyMiddleware).
  app.addHook("onSend", idempotencyOnSend);

  // 2. Metrics & Request Latency Tracker
  app.addHook("onRequest", async (request: FastifyRequest) => {
    // @ts-expect-error adding startTime to request
    request.startTime = process.hrtime();
  });

  app.addHook(
    "onResponse",
    async (request: FastifyRequest, reply: FastifyReply) => {
      // @ts-expect-error retrieving startTime from request
      if (request.startTime) {
        // @ts-expect-error hrtime diff
        const diff = process.hrtime(request.startTime);
        const durationSeconds = diff[0] + diff[1] / 1e9;
        // The route pattern, never the raw URL (bounded cardinality, QA-48).
        const route = routeLabel(request);

        httpRequestDurationHistogram.observe(
          {
            method: request.method,
            route,
            status_code: reply.statusCode,
          },
          durationSeconds,
        );
      }
    },
  );

  // 3. Security Headers (Helmet)
  await app.register(helmet, {
    contentSecurityPolicy: env.NODE_ENV === "production",
    crossOriginEmbedderPolicy: false,
  });

  // 4. CORS
  await app.register(cors, {
    origin: env.CORS_ORIGIN === "*" ? true : env.CORS_ORIGIN.split(","),
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Correlation-Id",
      "Idempotency-Key",
      "x-divish-signature",
    ],
    exposedHeaders: ["X-Correlation-Id", "X-Idempotent-Replay"],
    credentials: true,
  });

  // 5. Distributed / In-Memory Rate Limiting
  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX_PER_MINUTE,
    timeWindow: "1 minute",
    allowList: ["/healthz", "/readyz"],
  });

  // 6. OpenAPI & Swagger Documentation (generated from the Zod route schemas)
  // The document is always built (scripts/generate-openapi.ts reads it);
  // only serving it is configurable. Shared DTOs become named components.
  await app.register(swagger, {
    transform: createJsonSchemaTransform({
      schemaRegistry: apiSchemaRegistry,
      zodToJsonConfig,
    }),
    transformObject: (input) =>
      pruneUnusedComponents(
        createJsonSchemaTransformObject({
          schemaRegistry: apiSchemaRegistry,
          zodToJsonConfig,
        })(input),
      ),
    openapi: {
      info: {
        title: "Divish Telemedicine Backend API",
        description:
          "Production-grade RESTful API specification for Divish Telemedicine System covering authentication, doctor profiles, atomic booking, consultation lifecycle, encrypted prescriptions, and payment reconciliation.",
        version: "1.0.0",
        contact: {
          name: "Divish Telemedicine Engineering Team",
          email: "engineering@divish.local",
        },
      },
      // Relative, so the committed document does not depend on PORT.
      servers: [{ url: "/", description: "This server" }],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description:
              "Enter your JWT access token generated by /api/v1/auth/login",
          },
        },
      },
    },
  });

  // Swagger UI and /docs/json: on by default except in production (QA-48).
  if (env.ENABLE_API_DOCS ?? env.NODE_ENV !== "production") {
    await app.register(swaggerUi, {
      routePrefix: "/docs",
      uiConfig: {
        docExpansion: "list",
        deepLinking: true,
      },
      staticCSP: true,
    });
  }

  // 7. Centralized Error Handler
  app.setErrorHandler(errorHandler);
  // Unknown URLs count against the rate limit too (the plugin skips the
  // not-found handler by default, which would leave 404 floods unlimited).
  app.setNotFoundHandler({ preHandler: app.rateLimit() }, notFoundHandler);

  // 8. Register Application Routes
  await registerRoutes(app);

  return app;
}
