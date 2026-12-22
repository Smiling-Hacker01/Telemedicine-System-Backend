import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import fs from "node:fs";
import { createApp } from "../../src/app/create-app.js";
import { OPENAPI_PATH, renderOpenApi } from "../../src/app/openapi.js";
import { env } from "../../src/config/environment.js";

describe("OpenAPI Contract & Observability Health Endpoints", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("Liveness Probe: /healthz should return 200 OK with UP status", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/healthz",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("UP");
    expect(body.uptimeSeconds).toBeGreaterThan(0);
  });

  it("Readiness Probe: /readyz should return 200 OK with dependency health breakdown", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/readyz",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("READY");
    expect(body.dependencies.database).toBe("HEALTHY");
    expect(body.dependencies.redis).toBe("HEALTHY");
  });

  it("Prometheus Metrics: /metrics should return text/plain Prometheus metrics format", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: `Bearer ${env.METRICS_TOKEN}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body).toContain("amrutam_");
  });

  it("Swagger Documentation: /docs/json should return valid OpenAPI 3.x schema", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/docs/json",
    });

    expect(res.statusCode).toBe(200);
    const schema = res.json();
    expect(schema.openapi).toMatch(/^3\./);
    expect(schema.info.title).toBe("Amrutam Telemedicine Backend API");
    expect(schema.paths).toBeDefined();
  });

  it("documents response bodies from the route schemas (Phase 5)", async () => {
    const schema = (
      await app.inject({ method: "GET", url: "/docs/json" })
    ).json();
    const ref =
      schema.paths["/api/v1/doctors/{id}"].get.responses["200"].content[
        "application/json"
      ].schema.properties.data.properties.doctor.$ref;
    expect(ref).toBe("#/components/schemas/PublicDoctor");
    const doctor = schema.components.schemas.PublicDoctor;
    expect(Object.keys(doctor.properties)).toContain("consultationFee");
    expect(Object.keys(doctor.properties)).not.toContain("email");
  });

  // QA-44: the committed document is the generated one, and it is useful.
  describe("committed OpenAPI document (docs/api/openapi.json)", () => {
    it("is up to date (run npm run openapi:generate)", () => {
      const committed = fs
        .readFileSync(OPENAPI_PATH, "utf8")
        .replace(/\r\n/g, "\n");
      expect(committed === renderOpenApi(app)).toBe(true);
    });

    it("names its shared DTOs, and every $ref resolves", () => {
      const spec = JSON.parse(fs.readFileSync(OPENAPI_PATH, "utf8"));
      const names = Object.keys(spec.components.schemas);
      for (const dto of [
        "PublicDoctor",
        "AdminDoctor",
        "Consultation",
        "Slot",
        "Prescription",
        "PaginationMeta",
      ]) {
        expect(names).toContain(dto);
      }
      const refs = [
        ...JSON.stringify(spec).matchAll(/"#\/components\/schemas\/([^"]+)"/g),
      ].map((m) => m[1]!);
      expect(refs.length).toBeGreaterThan(20);
      expect(refs.filter((r) => !names.includes(r))).toEqual([]);
    });

    it("documents every API route with a response body", () => {
      const spec = JSON.parse(fs.readFileSync(OPENAPI_PATH, "utf8"));
      const toOpenApi = (url: string) => url.replace(/:(\w+)/g, "{$1}");
      for (const r of app.routeTable.filter((r) =>
        r.url.startsWith("/api/v1"),
      )) {
        // A prefix-root route ("/") is documented with its trailing slash.
        const path = toOpenApi(r.url);
        const op = (spec.paths[path] ?? spec.paths[`${path}/`])?.[
          r.method.toLowerCase()
        ];
        expect(op, `${r.method} ${r.url}`).toBeDefined();
        expect(Object.keys(op.responses).length).toBeGreaterThan(0);
      }
    });
  });

  it("every route declares its request: params for path parameters, a body for writes", () => {
    // Deliberately body-less: webhooks are verified on their raw bytes, and
    // the others are actions on the caller or the path's resource.
    const noBody = new Set([
      "POST /api/v1/payments/webhook",
      "POST /api/v1/webhooks/livekit",
      "POST /api/v1/consultations/:id/room-token",
      "POST /api/v1/consultations/:id/chat-ticket",
      "POST /api/v1/auth/logout-all",
      "POST /api/v1/auth/verify-email/resend",
      "POST /api/v1/files/:id/complete",
      "POST /api/v1/doctors/me/verification-requests/:id/submit",
      "POST /api/v1/notifications/:id/read",
      "POST /api/v1/notifications/read-all",
      "POST /api/v1/admin/reviews/:id/unhide",
    ]);
    const problems: string[] = [];
    for (const r of app.routeTable.filter((r) => r.url.startsWith("/api/"))) {
      const key = `${r.method} ${r.url}`;
      if (r.url.includes(":") && !r.requestSchemas.includes("params")) {
        problems.push(`${key}: no params schema`);
      }
      if (
        ["POST", "PUT", "PATCH"].includes(r.method) &&
        !noBody.has(key) &&
        !r.requestSchemas.includes("body")
      ) {
        problems.push(`${key}: no body schema`);
      }
    }
    expect(problems).toEqual([]);
  });
});
