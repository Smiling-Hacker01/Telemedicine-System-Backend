/**
 * Phase 7 integration suite: /metrics access and label cardinality, and
 * whether the API docs are served (QA-48).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { env } from "../../src/config/environment.js";
import { UNMATCHED_ROUTE } from "../../src/infrastructure/observability/metrics.js";
import { buildTestApp, uniqueTag } from "../helpers/index.js";

type MutableEnv = {
  NODE_ENV: string;
  METRICS_TOKEN?: string;
  ENABLE_API_DOCS?: boolean;
};

/** Runs `fn` with some env values changed, then restores them. */
async function withEnv<T>(
  changes: Partial<MutableEnv>,
  fn: () => Promise<T>,
): Promise<T> {
  const target = env as unknown as MutableEnv;
  const saved = { ...target };
  Object.assign(target, changes);
  try {
    return await fn();
  } finally {
    Object.assign(target, saved);
    if (!("ENABLE_API_DOCS" in saved)) delete target.ENABLE_API_DOCS;
  }
}

describe("Phase 7 — observability (integration)", () => {
  let app: FastifyInstance;
  const auth = () => ({ authorization: `Bearer ${env.METRICS_TOKEN}` });
  const scrape = async () => {
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    return res.body;
  };
  /** Distinct `route` label values of the request-duration histogram. */
  const routeLabels = (body: string) =>
    new Set(
      [
        ...body.matchAll(
          /^amrutam_http_request_duration_seconds_count\{[^}]*route="([^"]*)"/gm,
        ),
      ].map((m) => m[1]!),
    );

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  describe("/metrics access", () => {
    it("refuses a missing, malformed or wrong token with 401 and a challenge", async () => {
      for (const authorization of [
        undefined,
        "",
        `Basic ${env.METRICS_TOKEN}`,
        `Bearer ${env.METRICS_TOKEN}x`,
        "Bearer short",
        `bearer ${env.METRICS_TOKEN}`,
      ]) {
        const res = await app.inject({
          method: "GET",
          url: "/metrics",
          headers: authorization === undefined ? {} : { authorization },
        });
        expect(res.statusCode).toBe(401);
        expect(res.json().errorCode).toBe("UNAUTHORIZED");
        expect(res.headers["www-authenticate"]).toBe('Bearer realm="metrics"');
        expect(res.body).not.toContain("amrutam_");
      }
    });

    it("serves Prometheus text with the right token", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/metrics",
        headers: auth(),
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/plain");
      expect(res.body).toContain("amrutam_process_cpu");
    });

    it("is disabled (404) in production when no token is configured", async () => {
      await withEnv(
        { NODE_ENV: "production", METRICS_TOKEN: undefined },
        async () => {
          const res = await app.inject({ method: "GET", url: "/metrics" });
          expect(res.statusCode).toBe(404);
          expect(res.body).not.toContain("amrutam_");
        },
      );
    });

    it("is open outside production when no token is configured", async () => {
      await withEnv(
        { NODE_ENV: "development", METRICS_TOKEN: undefined },
        async () => {
          const res = await app.inject({ method: "GET", url: "/metrics" });
          expect(res.statusCode).toBe(200);
        },
      );
    });
  });

  describe("route label cardinality", () => {
    it("500 unknown URLs add no route label values", async () => {
      const before = routeLabels(await scrape());
      const tag = uniqueTag();
      for (let i = 0; i < 500; i++) {
        await app.inject({
          method: "GET",
          url: `/api/v1/probe-${tag}-${i}?x=${i}`,
        });
      }
      const after = routeLabels(await scrape());
      const added = [...after].filter((l) => !before.has(l));
      expect(added.every((l) => l === UNMATCHED_ROUTE)).toBe(true);
      expect([...after].some((l) => l.includes(tag))).toBe(false);
      expect(after.has(UNMATCHED_ROUTE)).toBe(true);
    });

    it("a matched route is labelled with its pattern, never the id", async () => {
      const id = randomUUID();
      await app.inject({ method: "GET", url: `/api/v1/doctors/${id}` });
      const body = await scrape();
      expect(routeLabels(body).has("/api/v1/doctors/:id")).toBe(true);
      expect(body).not.toContain(id);
    });
  });

  it("unknown URLs are rate limited like any other request", async () => {
    // A fresh instance, so this file's other requests do not share the budget.
    const fresh = await buildTestApp();
    try {
      let limitedAt = -1;
      for (let i = 1; i <= env.RATE_LIMIT_MAX_PER_MINUTE + 5; i++) {
        const res = await fresh.inject({
          method: "GET",
          url: `/api/v1/flood-${i}`,
        });
        if (res.statusCode === 429) {
          limitedAt = i;
          expect(res.json().errorCode).toBe("RATE_LIMIT_EXCEEDED");
          break;
        }
        expect(res.statusCode).toBe(404);
      }
      expect(limitedAt).toBe(env.RATE_LIMIT_MAX_PER_MINUTE + 1);
    } finally {
      await fresh.close();
    }
  });

  describe("API docs", () => {
    const docsStatus = async () => {
      const docsApp = await buildTestApp();
      try {
        const json = await docsApp.inject({ method: "GET", url: "/docs/json" });
        const ui = await docsApp.inject({ method: "GET", url: "/docs" });
        return { json: json.statusCode, ui: ui.statusCode };
      } finally {
        await docsApp.close();
      }
    };

    it("are off in production by default", async () => {
      const status = await withEnv(
        { NODE_ENV: "production", ENABLE_API_DOCS: undefined },
        docsStatus,
      );
      expect(status).toEqual({ json: 404, ui: 404 });
    });

    it("can be turned on in production, and off elsewhere", async () => {
      const on = await withEnv(
        { NODE_ENV: "production", ENABLE_API_DOCS: true },
        docsStatus,
      );
      expect(on.json).toBe(200);
      const off = await withEnv({ ENABLE_API_DOCS: false }, docsStatus);
      expect(off).toEqual({ json: 404, ui: 404 });
    });

    it("are on outside production by default", async () => {
      const status = await withEnv({ ENABLE_API_DOCS: undefined }, docsStatus);
      expect(status.json).toBe(200);
    });
  });
});
