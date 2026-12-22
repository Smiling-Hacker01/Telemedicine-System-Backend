/**
 * Phase 7 regression tests: observability, API docs & tooling.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { env } from "../../src/config/environment.js";
import { PrismaClient } from "@prisma/client";
import { buildTestApp, uniqueTag } from "../helpers/index.js";

describe("Phase 7 — observability, docs & tooling", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("QA-44: the committed OpenAPI document contains component schemas", () => {
    const spec = JSON.parse(
      fs.readFileSync(path.resolve("docs/api/openapi.json"), "utf8"),
    );
    expect(Object.keys(spec.components?.schemas ?? {}).length).toBeGreaterThan(
      0,
    );
  });

  it("QA-48a: unmatched URLs do not create new metric label values", async () => {
    const junk = `/api/v1/junk-${uniqueTag()}`;
    await app.inject({ method: "GET", url: junk });
    const metrics = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: `Bearer ${env.METRICS_TOKEN}` },
    });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain("amrutam_http_request_duration_seconds");
    expect(metrics.body).not.toContain(junk);
  });

  it("QA-48b: /metrics requires a bearer token", async () => {
    const res = await app.inject({ method: "GET", url: "/metrics" });
    expect(res.statusCode).toBe(401);
  });

  it("QA-47b: the seed script can run twice on the same database", async () => {
    // Runs against a throwaway database so the shared test DB is untouched.
    const url = new URL(env.DATABASE_URL);
    const scratchDb = `amrutam_seedcheck_${uniqueTag()}`;
    const adminUrl = new URL(url);
    adminUrl.pathname = "/postgres";
    const scratchUrl = new URL(url);
    scratchUrl.pathname = `/${scratchDb}`;
    const run = (
      cmd: string,
      args: string[],
      extraEnv: Record<string, string> = {},
    ) =>
      execFileSync(cmd, args, {
        env: { ...process.env, ...extraEnv },
        stdio: "pipe",
        shell: process.platform === "win32",
      });
    const exec = (sql: string) =>
      execFileSync(
        "npx",
        ["prisma", "db", "execute", "--url", adminUrl.toString(), "--stdin"],
        {
          input: sql,
          stdio: ["pipe", "pipe", "pipe"],
          shell: process.platform === "win32",
        },
      );
    exec(`CREATE DATABASE "${scratchDb}";`);
    try {
      const dbEnv = {
        DATABASE_URL: scratchUrl.toString(),
        NODE_ENV: "development",
      };
      run("npx", ["prisma", "migrate", "deploy"], dbEnv);
      const counts = async () => {
        const db = new PrismaClient({ datasourceUrl: scratchUrl.toString() });
        try {
          return {
            users: await db.user.count(),
            doctors: await db.doctor.count(),
            slots: await db.availabilitySlot.count(),
            consultations: await db.consultation.count(),
            payments: await db.payment.count(),
            prescriptions: await db.prescription.count(),
          };
        } finally {
          await db.$disconnect();
        }
      };
      run("npx", ["tsx", "prisma/seed.ts"], dbEnv);
      const first = await counts();
      expect(first).toMatchObject({ doctors: 3, consultations: 1 });
      run("npx", ["tsx", "prisma/seed.ts"], dbEnv); // must not throw
      expect(await counts()).toEqual(first); // and must change nothing
    } finally {
      exec(`DROP DATABASE IF EXISTS "${scratchDb}" WITH (FORCE);`);
    }
  }, 180_000);
});
