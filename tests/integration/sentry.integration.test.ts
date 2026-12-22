/**
 * Sentry reporting end to end (Phase 8): a local server stands in for
 * Sentry, so we can see exactly what would leave the service.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { createApp } from "../../src/app/create-app.js";
import {
  captureError,
  flushSentry,
  initSentry,
} from "../../src/infrastructure/observability/sentry.js";
import { authenticateToken } from "../../src/shared/middleware/auth.middleware.js";
import { NotFoundError } from "../../src/shared/errors/app-error.js";
import { TestData, authHeader } from "../helpers/index.js";

describe("Sentry reporting", () => {
  let server: Server;
  let app: FastifyInstance;
  const envelopes: string[] = [];
  const data = new TestData();

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        envelopes.push(
          (req.headers["content-encoding"] === "gzip"
            ? gunzipSync(body)
            : body
          ).toString("utf8"),
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    expect(
      initSentry({
        dsn: `http://publickey@127.0.0.1:${port}/1`,
        environment: "test",
      }),
    ).toBe(true);

    app = await createApp();
    app.get(
      "/__boom/:id",
      { preHandler: [authenticateToken] },
      async (request) => {
        if ((request.query as { kind?: string }).kind === "client") {
          throw new NotFoundError("Thing", "x");
        }
        const err = new Error(
          "Invalid `prisma.prescription.create()` invocation:\n{ diagnosis: 'Amlapitta', patient: 'asha@example.com' }",
        );
        throw err;
      },
    );
    await app.ready();
  });

  afterAll(async () => {
    await flushSentry();
    await data.cleanup();
    await app.close();
    await new Promise((r) => server.close(r));
  });

  const events = () =>
    envelopes
      .flatMap((e) => e.split("\n"))
      .filter((line) => line.startsWith("{") && line.includes('"exception"'))
      .map((line) => JSON.parse(line));

  it("is off without a DSN", () => {
    expect(initSentry({ environment: "test" })).toBe(false);
  });

  it("reports a 5xx with tags and nothing personal", async () => {
    const user = await data.createPatient();
    const res = await app.inject({
      method: "GET",
      url: "/__boom/42?token=supersecret&email=asha@example.com",
      headers: {
        ...authHeader(user),
        cookie: "session=abc",
        "x-correlation-id": "corr-sentry-1",
      },
    });
    expect(res.statusCode).toBe(500);
    // The client never sees the internal message.
    expect(res.body).not.toContain("prisma");

    // 4xx is not a server fault: not reported.
    const client = await app.inject({
      method: "GET",
      url: "/__boom/1?kind=client",
      headers: authHeader(user),
    });
    expect(client.statusCode).toBe(404);

    await flushSentry();
    const sent = events();
    expect(sent).toHaveLength(1);
    const event = sent[0];
    expect(event.environment).toBe("test");
    expect(event.tags).toMatchObject({
      route: "/__boom/:id",
      method: "GET",
      correlationId: "corr-sentry-1",
    });
    expect(event.user).toEqual({ id: user.id });
    expect(event.exception.values[0].value).toBe(
      "Invalid `prisma.prescription.create()` invocation:",
    );

    const wire = envelopes.join("\n");
    for (const leak of [
      "supersecret",
      "asha@example.com",
      "Amlapitta",
      "session=abc",
      "Bearer ",
      user.email,
    ]) {
      expect(wire, leak).not.toContain(leak);
    }
  });

  it("captureError is a no-op once Sentry is closed", async () => {
    const before = envelopes.length;
    captureError(new Error("after close"));
    await new Promise((r) => setTimeout(r, 50));
    expect(envelopes.length).toBe(before);
  });
});
