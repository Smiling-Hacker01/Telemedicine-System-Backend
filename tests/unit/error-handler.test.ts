import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { FastifyRequest } from "fastify";
import {
  buildProblemDocument,
  mapErrorToProblem,
} from "../../src/app/error-handler.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../src/shared/errors/app-error.js";

function prismaError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError("prisma failure", {
    code,
    clientVersion: "test",
    meta,
  });
}

function fastifyError(props: Record<string, unknown>, message = "boom") {
  return Object.assign(new Error(message), props);
}

describe("mapErrorToProblem", () => {
  it("passes AppError subclasses through unchanged", () => {
    expect(mapErrorToProblem(new NotFoundError("Doctor"))).toMatchObject({
      status: 404,
      errorCode: "NOT_FOUND",
      detail: "Doctor not found",
      isServerFault: false,
    });
    expect(mapErrorToProblem(new ConflictError("taken")).status).toBe(409);
    expect(
      mapErrorToProblem(new ValidationError("bad", [{ field: "x" }])).errors,
    ).toEqual([{ field: "x" }]);
  });

  it("maps a route-schema validation error to 400 with dotted field paths", () => {
    const err = fastifyError({
      statusCode: 400,
      code: "FST_ERR_VALIDATION",
      validationContext: "body",
      validation: [
        {
          keyword: "too_big",
          instancePath: "/medications/0/name",
          schemaPath: "#/medications/0/name/too_big",
          params: {},
          message: "String must contain at most 200 character(s)",
        },
      ],
    });
    const problem = mapErrorToProblem(err);
    expect(problem).toMatchObject({
      status: 400,
      errorCode: "REQUEST_VALIDATION_FAILED",
      isServerFault: false,
    });
    expect(problem.errors).toEqual([
      {
        location: "body",
        path: "medications.0.name",
        message: "String must contain at most 200 character(s)",
        code: "too_big",
      },
    ]);
  });

  it("maps a hand-parsed ZodError to 400", () => {
    const result = z
      .object({ email: z.string().email() })
      .safeParse({ email: "x" });
    expect(result.success).toBe(false);
    const problem = mapErrorToProblem(result.error);
    expect(problem.status).toBe(400);
    expect(problem.errorCode).toBe("REQUEST_VALIDATION_FAILED");
    expect(problem.errors).toEqual([
      expect.objectContaining({ path: "email", code: "invalid_format" }),
    ]);
  });

  it.each([
    ["P2002", 409, "UNIQUE_CONSTRAINT_VIOLATION"],
    ["P2025", 404, "RESOURCE_NOT_FOUND"],
    ["P2000", 400, "VALUE_TOO_LONG"],
    ["P2020", 400, "VALUE_OUT_OF_RANGE"],
    ["P2023", 400, "INVALID_IDENTIFIER"],
  ])("maps Prisma %s to %i %s", (code, status, errorCode) => {
    expect(mapErrorToProblem(prismaError(code))).toMatchObject({
      status,
      errorCode,
      isServerFault: false,
    });
  });

  it("names the conflicting columns for P2002", () => {
    expect(
      mapErrorToProblem(prismaError("P2002", { target: ["email"] })).detail,
    ).toBe("A record with this email already exists");
  });

  it("treats unknown Prisma codes and validation errors as server faults", () => {
    expect(mapErrorToProblem(prismaError("P1001"))).toMatchObject({
      status: 500,
      isServerFault: true,
    });
    const validation = new Prisma.PrismaClientValidationError("bad query", {
      clientVersion: "test",
    });
    expect(mapErrorToProblem(validation).status).toBe(500);
  });

  it.each([
    [400, "FST_ERR_CTP_INVALID_JSON_BODY", "MALFORMED_JSON_BODY"],
    [400, "FST_ERR_CTP_EMPTY_JSON_BODY", "EMPTY_JSON_BODY"],
    [413, "FST_ERR_CTP_BODY_TOO_LARGE", "PAYLOAD_TOO_LARGE"],
    [415, "FST_ERR_CTP_INVALID_MEDIA_TYPE", "UNSUPPORTED_MEDIA_TYPE"],
    [429, undefined, "RATE_LIMIT_EXCEEDED"],
    [404, undefined, "ROUTE_NOT_FOUND"],
    [405, "SOMETHING_ELSE", "BAD_REQUEST"],
  ])("maps Fastify %i (%s) to %s", (statusCode, code, errorCode) => {
    expect(mapErrorToProblem(fastifyError({ statusCode, code }))).toMatchObject(
      {
        status: statusCode,
        errorCode,
        isServerFault: false,
      },
    );
  });

  it("treats errors with a 5xx statusCode, system errors and non-errors as 500", () => {
    expect(mapErrorToProblem(fastifyError({ statusCode: 503 })).status).toBe(
      500,
    );
    expect(
      mapErrorToProblem(fastifyError({ code: "ECONNREFUSED" })).status,
    ).toBe(500);
    expect(mapErrorToProblem(new TypeError("x is undefined")).status).toBe(500);
    expect(mapErrorToProblem("a string").detail).toBe("Unknown error");
    expect(mapErrorToProblem(undefined).isServerFault).toBe(true);
  });

  it.each(["P2024", "P2028"])(
    "reports database overload (%s) as a retryable 503, not a 500",
    (code) => {
      expect(mapErrorToProblem(prismaError(code))).toEqual({
        status: 503,
        title: "ServiceUnavailableError",
        errorCode: "SERVICE_UNAVAILABLE",
        detail: "The service is busy. Please retry shortly.",
        isServerFault: false,
      });
    },
  );
});

describe("buildProblemDocument", () => {
  const request = {
    url: "/api/v1/x?y=1",
    correlationId: "corr-1",
  } as unknown as FastifyRequest;

  it("builds an RFC 7807 document with a stable type URL", () => {
    const doc = buildProblemDocument(
      mapErrorToProblem(prismaError("P2002")),
      request,
    );
    expect(doc).toMatchObject({
      type: "https://api.amrutam.co.in/errors/unique-constraint-violation",
      title: "ConflictError",
      status: 409,
      instance: "/api/v1/x?y=1",
      errorCode: "UNIQUE_CONSTRAINT_VIOLATION",
      correlationId: "corr-1",
    });
    expect(Number.isNaN(Date.parse(doc.timestamp))).toBe(false);
    expect(doc).not.toHaveProperty("errors");
  });

  it("hides internal error messages outside development", () => {
    const doc = buildProblemDocument(
      mapErrorToProblem(new Error("connection string postgres://secret")),
      request,
    );
    expect(doc.status).toBe(500);
    expect(doc.detail).not.toContain("secret");
  });

  it("falls back to an 'unknown' correlation id", () => {
    const doc = buildProblemDocument(
      mapErrorToProblem(new NotFoundError("Doctor")),
      { url: "/" } as unknown as FastifyRequest,
    );
    expect(doc.correlationId).toBe("unknown");
  });
});
