/**
 * Fuzz-style guard for QA-04/QA-27/QA-31/QA-32: no route may answer bad client
 * input with a 5xx. Every registered route is discovered automatically, so a new
 * route without a schema is caught here too.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { RouteTableEntry } from "../../src/app/create-app.js";
import { authHeader, buildTestApp, TestData } from "../helpers/index.js";

const SKIP_PREFIXES = ["/docs", "/metrics", "/healthz", "/readyz"];

const BAD_PARAMS = [
  "not-a-uuid",
  randomUUID(),
  "00000000-0000-0000-0000-000000000000",
  "%00",
  "1%27%20OR%201%3D1",
  "x".repeat(2_000),
];

const BAD_BODIES: unknown[] = [
  {},
  [],
  "just a string",
  42,
  null,
  { __proto__: { polluted: true }, constructor: { prototype: { x: 1 } } },
  {
    email: "x".repeat(10_000),
    password: { nested: true },
    slotId: "not-a-uuid",
    consultationId: randomUUID(),
    date: "2026-02-31",
    startTime: "2026-13-01T00:00:00Z",
    endTime: "yesterday",
    consultationFee: 1e20,
    specialties: [null, 1, "x".repeat(5_000)],
    medications: Array(500).fill({ name: "x" }),
    status: "BOGUS",
    isVerified: "yes",
    phone: "+".repeat(50),
  },
];

const BAD_QUERIES = [
  "page=-1&limit=abc",
  "page=99999999999999999999&limit=1e308",
  "status=BOGUS&availableDate=2026-02-31&minFee=abc&maxFee=-5",
  "startDate=garbage&endDate=2026-13-01&doctorId=not-a-uuid",
  "sortBy=DROP%20TABLE&minRating=NaN&minExperience=Infinity",
  "actorId=1&action=" + "x".repeat(5_000),
];

let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `10.77.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

describe("Input fuzzing — client mistakes never produce a 5xx", () => {
  let app: FastifyInstance;
  let routes: RouteTableEntry[] = [];
  const data = new TestData();
  const identities: Record<string, Record<string, string>> = {};

  beforeAll(async () => {
    app = await buildTestApp();
    routes = app.routeTable.filter(
      (r) => r.url !== "*" && !SKIP_PREFIXES.some((p) => r.url.startsWith(p)),
    );

    const patient = await data.createPatient();
    const { user: doctor } = await data.createDoctor();
    const admin = await data.createAdmin();
    identities.anonymous = {};
    identities.patient = authHeader(patient);
    identities.doctor = authHeader(doctor);
    identities.admin = authHeader(admin, { mfaVerified: true });
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  it("discovers the API routes", () => {
    expect(routes.length).toBeGreaterThanOrEqual(20);
    expect(routes.some((r) => r.url.includes(":id"))).toBe(true);
  });

  it("answers every malformed request with a 4xx problem document", async () => {
    const failures: string[] = [];

    for (const route of routes) {
      const paths = route.url.includes(":")
        ? BAD_PARAMS.map((p) => route.url.replace(/:[A-Za-z]+/g, p))
        : [route.url];
      const hasBody = ["POST", "PUT", "PATCH"].includes(route.method);

      const requests: InjectOptions[] = [];
      for (const path of paths) {
        for (const query of BAD_QUERIES) {
          requests.push({
            method: route.method as InjectOptions["method"],
            url: `${path}?${query}`,
          });
        }
        if (hasBody) {
          for (const body of BAD_BODIES) {
            requests.push({
              method: route.method as InjectOptions["method"],
              url: path,
              payload: JSON.stringify(body),
              headers: { "content-type": "application/json" },
            });
          }
          requests.push({
            method: route.method as InjectOptions["method"],
            url: path,
            payload: "{not json",
            headers: { "content-type": "application/json" },
          });
          requests.push({
            method: route.method as InjectOptions["method"],
            url: path,
            payload: "a=b",
            headers: { "content-type": "text/plain" },
          });
        }
      }

      for (const [who, headers] of Object.entries(identities)) {
        for (const req of requests) {
          const res = await app.inject({
            ...req,
            headers: { ...(req.headers ?? {}), ...headers },
            remoteAddress: nextIp(),
          });
          const label = `${who} ${req.method} ${String(req.url).slice(0, 120)}`;
          if (res.statusCode >= 500) {
            failures.push(
              `${label} -> ${res.statusCode} ${res.body.slice(0, 200)}`,
            );
            continue;
          }
          if (res.statusCode >= 400) {
            const body = res.json();
            if (
              body.status !== res.statusCode ||
              typeof body.errorCode !== "string"
            ) {
              failures.push(
                `${label} -> ${res.statusCode} not a problem document`,
              );
            }
          }
        }
      }
    }

    expect(failures).toEqual([]);
  }, 300_000);
});
