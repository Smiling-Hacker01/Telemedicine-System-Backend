import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { Prisma } from "@prisma/client";
import { isTransientDatabaseError } from "../shared/db/transaction-retry.js";
import { ZodError } from "zod";
import { AppError } from "../shared/errors/app-error.js";
import type { ApiErrorResponse } from "../shared/types/api.types.js";
import { logger } from "../config/logger.js";
import { env } from "../config/environment.js";
import { captureError } from "../infrastructure/observability/sentry.js";

const ERROR_TYPE_BASE = "https://api.amrutam.co.in/errors/";

/** One field-level problem in a 400 response. */
export interface FieldError {
  /** Where the bad value was: body, querystring, params or headers. */
  location?: string;
  /** Dotted path to the field, e.g. `medications.0.name`. Empty for the whole object. */
  path: string;
  message: string;
  code: string;
}

/** The error mapped to an HTTP problem, before request-specific fields are added. */
export interface MappedProblem {
  status: number;
  title: string;
  errorCode: string;
  detail: string;
  errors?: unknown;
  /** True when this is an unexpected server-side failure. */
  isServerFault: boolean;
}

/** Prisma error codes that are caused by client input, and how to report them. */
const PRISMA_CLIENT_ERRORS: Record<
  string,
  {
    status: number;
    title: string;
    errorCode: string;
    detail: (e: Prisma.PrismaClientKnownRequestError) => string;
  }
> = {
  P2002: {
    status: 409,
    title: "ConflictError",
    errorCode: "UNIQUE_CONSTRAINT_VIOLATION",
    detail: (e) => {
      const target =
        (e.meta?.target as string[] | undefined)?.join(", ") || "field";
      return `A record with this ${target} already exists`;
    },
  },
  P2025: {
    status: 404,
    title: "NotFoundError",
    errorCode: "RESOURCE_NOT_FOUND",
    detail: () => "The requested resource was not found",
  },
  P2000: {
    status: 400,
    title: "ValidationError",
    errorCode: "VALUE_TOO_LONG",
    detail: () => "A provided value is too long for its field",
  },
  P2020: {
    status: 400,
    title: "ValidationError",
    errorCode: "VALUE_OUT_OF_RANGE",
    detail: () => "A provided value is out of range for its field",
  },
  P2023: {
    status: 400,
    title: "ValidationError",
    errorCode: "INVALID_IDENTIFIER",
    detail: () => "A provided identifier is malformed",
  },
};

/** Stable error codes for Fastify's own client errors. */
const FASTIFY_ERROR_CODES: Record<string, string> = {
  FST_ERR_CTP_INVALID_JSON_BODY: "MALFORMED_JSON_BODY",
  FST_ERR_CTP_EMPTY_JSON_BODY: "EMPTY_JSON_BODY",
  FST_ERR_CTP_BODY_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  FST_ERR_CTP_INVALID_MEDIA_TYPE: "UNSUPPORTED_MEDIA_TYPE",
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: "INVALID_CONTENT_LENGTH",
  FST_ERR_BAD_URL: "MALFORMED_URL",
  FST_ERR_MAX_PARAM_LENGTH: "URI_TOO_LONG",
};

const STATUS_TITLES: Record<number, string> = {
  400: "BadRequestError",
  401: "UnauthorizedError",
  403: "ForbiddenError",
  404: "NotFoundError",
  405: "MethodNotAllowedError",
  406: "NotAcceptableError",
  409: "ConflictError",
  413: "PayloadTooLargeError",
  414: "URITooLongError",
  415: "UnsupportedMediaTypeError",
  429: "TooManyRequestsError",
};

function fromZodIssues(
  issues: ZodError["issues"],
  location?: string,
): FieldError[] {
  return issues.map((issue) => ({
    ...(location ? { location } : {}),
    path: issue.path.join("."),
    message: issue.message,
    code: issue.code,
  }));
}

/** Fastify request-validation errors produced by fastify-type-provider-zod. */
function fromFastifyValidation(error: FastifyError): FieldError[] {
  const location = (error as FastifyError & { validationContext?: string })
    .validationContext;
  return (error.validation ?? []).map((v) => ({
    ...(location ? { location } : {}),
    path: (v.instancePath ?? "").replace(/^\//, "").replace(/\//g, "."),
    message: v.message ?? "Invalid value",
    code: String(v.keyword ?? "invalid"),
  }));
}

function validationProblem(errors: FieldError[]): MappedProblem {
  return {
    status: 400,
    title: "ValidationError",
    errorCode: "REQUEST_VALIDATION_FAILED",
    detail:
      "The request is invalid. See `errors` for the fields that failed validation.",
    errors,
    isServerFault: false,
  };
}

/**
 * Maps any thrown value to an HTTP problem. Order matters: the most specific
 * error types are checked first, and anything unrecognised is a 500.
 */
export function mapErrorToProblem(error: unknown): MappedProblem {
  // 1. Domain errors thrown on purpose by services.
  if (error instanceof AppError) {
    return {
      status: error.statusCode,
      title: error.name,
      errorCode: error.errorCode,
      detail: error.message,
      errors: error.details,
      isServerFault: error.statusCode >= 500,
    };
  }

  // 2. Request schema validation (route `schema` via the Zod type provider).
  if (
    isFastifyError(error) &&
    Array.isArray(error.validation) &&
    error.validation.length > 0
  ) {
    return validationProblem(fromFastifyValidation(error));
  }

  // 3. A Zod schema parsed by hand somewhere (defence in depth).
  if (error instanceof ZodError) {
    return validationProblem(fromZodIssues(error.issues));
  }

  // 4a. The database could not serve the request in time (pool or
  // transaction timeout, after retries): overload, not a bug. Tell the client
  // to retry rather than reporting an internal error.
  if (isTransientDatabaseError(error)) {
    return {
      status: 503,
      title: "ServiceUnavailableError",
      errorCode: "SERVICE_UNAVAILABLE",
      detail: "The service is busy. Please retry shortly.",
      isServerFault: false,
    };
  }

  // 4. Prisma errors that are really bad client input.
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const mapping = PRISMA_CLIENT_ERRORS[error.code];
    if (mapping) {
      return {
        status: mapping.status,
        title: mapping.title,
        errorCode: mapping.errorCode,
        detail: mapping.detail(error),
        isServerFault: false,
      };
    }
  }

  // 5. Fastify / plugin client errors (bad JSON, 413, 415, rate limit 429, ...).
  if (
    isFastifyError(error) &&
    typeof error.statusCode === "number" &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  ) {
    const status = error.statusCode;
    const errorCode =
      (error.code && FASTIFY_ERROR_CODES[error.code]) ??
      (status === 429
        ? "RATE_LIMIT_EXCEEDED"
        : status === 404
          ? "ROUTE_NOT_FOUND"
          : "BAD_REQUEST");
    return {
      status,
      title: STATUS_TITLES[status] ?? "ClientError",
      errorCode,
      detail: error.message,
      isServerFault: false,
    };
  }

  // 6. Everything else is an unexpected server fault.
  return {
    status: 500,
    title: "InternalServerError",
    errorCode: "INTERNAL_SERVER_ERROR",
    detail: error instanceof Error ? error.message : "Unknown error",
    isServerFault: true,
  };
}

function isFastifyError(error: unknown): error is FastifyError {
  return (
    error instanceof Error &&
    ("statusCode" in error || "validation" in error || "code" in error)
  );
}

/** Internal details are only shown to developers running locally. */
function publicDetail(problem: MappedProblem): string {
  if (problem.isServerFault && env.NODE_ENV !== "development") {
    return "An unexpected error occurred. Please contact support with the correlation ID.";
  }
  return problem.detail;
}

export function buildProblemDocument(
  problem: MappedProblem,
  request: FastifyRequest,
): ApiErrorResponse {
  return {
    type: `${ERROR_TYPE_BASE}${problem.errorCode.toLowerCase().replace(/_/g, "-")}`,
    title: problem.title,
    status: problem.status,
    detail: publicDetail(problem),
    instance: request.url,
    errorCode: problem.errorCode,
    correlationId: request.correlationId || "unknown",
    timestamp: new Date().toISOString(),
    ...(problem.errors !== undefined ? { errors: problem.errors } : {}),
  };
}

export function errorHandler(
  error: FastifyError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const problem = mapErrorToProblem(error);
  const correlationId = request.correlationId || "unknown";

  if (problem.isServerFault) {
    logger.error(
      { err: error, correlationId, method: request.method, url: request.url },
      "Unhandled server error",
    );
    captureError(error, {
      correlationId,
      method: request.method,
      route: request.routeOptions.url,
      userId: request.user?.userId,
    });
  } else {
    logger.warn(
      {
        errorCode: problem.errorCode,
        status: problem.status,
        correlationId,
        url: request.url,
      },
      "Client error",
    );
  }

  if (problem.status === 503) reply.header("retry-after", "1");
  return reply
    .status(problem.status)
    .send(buildProblemDocument(problem, request));
}

/** RFC 7807 404 for routes that do not exist. */
export function notFoundHandler(request: FastifyRequest, reply: FastifyReply) {
  const problem: MappedProblem = {
    status: 404,
    title: "NotFoundError",
    errorCode: "ROUTE_NOT_FOUND",
    detail: `Route ${request.method} ${request.url.split("?")[0]} does not exist`,
    isServerFault: false,
  };
  return reply.status(404).send(buildProblemDocument(problem, request));
}
