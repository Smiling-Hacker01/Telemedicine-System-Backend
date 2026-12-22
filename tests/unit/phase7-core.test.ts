/**
 * Phase 7 unit tests: metric labels, /metrics access rules, the bearer-token
 * check and the new environment variables.
 */
import { describe, expect, it } from "vitest";
import {
  UNMATCHED_ROUTE,
  metricsAccess,
  routeLabel,
} from "../../src/infrastructure/observability/metrics.js";
import { hasBearerToken } from "../../src/infrastructure/observability/health.js";
import { refinedEnvironmentSchema } from "../../src/config/environment.js";
import fs from "node:fs";
import { apiComponentSchemas } from "../../src/app/api-components.js";
import { OPENAPI_PATH } from "../../src/app/openapi.js";

const TOKEN = "t".repeat(40);

describe("routeLabel (QA-48a)", () => {
  it("is the route pattern when a route matched", () => {
    expect(routeLabel({ routeOptions: { url: "/api/v1/doctors/:id" } })).toBe(
      "/api/v1/doctors/:id",
    );
  });

  it("is UNMATCHED otherwise, whatever the URL", () => {
    expect(routeLabel({})).toBe(UNMATCHED_ROUTE);
    expect(routeLabel({ routeOptions: {} })).toBe(UNMATCHED_ROUTE);
    expect(routeLabel({ routeOptions: { url: "" } })).toBe(UNMATCHED_ROUTE);
  });
});

describe("metricsAccess (QA-48b)", () => {
  it("needs the token whenever one is configured", () => {
    for (const NODE_ENV of ["production", "development", "test"]) {
      expect(metricsAccess({ NODE_ENV, METRICS_TOKEN: TOKEN })).toBe("token");
    }
  });

  it("without a token: disabled in production, open elsewhere", () => {
    expect(metricsAccess({ NODE_ENV: "production" })).toBe("disabled");
    expect(metricsAccess({ NODE_ENV: "development" })).toBe("open");
    expect(metricsAccess({ NODE_ENV: "test" })).toBe("open");
  });
});

describe("hasBearerToken", () => {
  it("accepts exactly `Bearer <token>`", () => {
    expect(hasBearerToken(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
  });

  it("rejects anything else, including different lengths", () => {
    for (const header of [
      undefined,
      "",
      TOKEN,
      `Basic ${TOKEN}`,
      `bearer ${TOKEN}`,
      `Bearer  ${TOKEN}`,
      `Bearer ${TOKEN} `,
      `Bearer ${TOKEN.slice(1)}`,
      `Bearer ${TOKEN}x`,
      "Bearer ",
    ]) {
      expect(hasBearerToken(header, TOKEN)).toBe(false);
    }
  });
});

describe("environment (QA-48)", () => {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== undefined),
  ) as Record<string, string>;

  it("METRICS_TOKEN is optional, at least 32 characters, and not another secret", () => {
    const { METRICS_TOKEN: _drop, ...without } = base;
    expect(refinedEnvironmentSchema.safeParse(without).success).toBe(true);
    expect(
      refinedEnvironmentSchema.safeParse({ ...base, METRICS_TOKEN: "short" })
        .success,
    ).toBe(false);
    const reused = refinedEnvironmentSchema.safeParse({
      ...base,
      METRICS_TOKEN: base.JWT_ACCESS_SECRET,
    });
    expect(reused.success).toBe(false);
    expect(reused.error?.issues[0]?.message).toBe(
      "METRICS_TOKEN must differ from JWT_ACCESS_SECRET",
    );
  });

  it("ENABLE_API_DOCS is true, false or unset", () => {
    const parse = (v?: string) => {
      const r = refinedEnvironmentSchema.safeParse({
        ...base,
        ENABLE_API_DOCS: v,
      });
      return r.success ? r.data.ENABLE_API_DOCS : "invalid";
    };
    expect(parse("true")).toBe(true);
    expect(parse("false")).toBe(false);
    expect(parse(undefined)).toBeUndefined();
    expect(parse("yes")).toBe("invalid");
    expect(parse("1")).toBe("invalid");
  });
});

describe("OpenAPI components (QA-44)", () => {
  it("are unique by shape, so every $ref names one schema", () => {
    // Two names for one shape would make the $ref replacement ambiguous.
    const spec = JSON.parse(fs.readFileSync(OPENAPI_PATH, "utf8"));
    const names = Object.keys(apiComponentSchemas);
    // Every component is one we registered (unused `...Input` copies pruned).
    expect(Object.keys(spec.components.schemas).sort()).toEqual(
      [...names].sort(),
    );
    const shapes = names.map((n) => JSON.stringify(spec.components.schemas[n]));
    expect(new Set(shapes).size).toBe(names.length);
  });
});
