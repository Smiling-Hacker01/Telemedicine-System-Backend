import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { authController } from "./auth.controller.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import { env } from "../../config/environment.js";
import { TooManyRequestsError } from "../../shared/errors/app-error.js";
import {
  disableMfaSchema,
  loginUserSchema,
  logoutSchema,
  mfaLoginSchema,
  mfaRecoveryLoginSchema,
  refreshTokenSchema,
  registerUserSchema,
  setupMfaSchema,
  verifyMfaSchema,
  type DisableMfaInput,
  type LoginUserInput,
  type SetupMfaInput,
  type VerifyMfaInput,
} from "./auth.schemas.js";
import { authResponses } from "./auth.dto.js";

/** Credential endpoints get a much lower per-IP limit than the global one. */
const authRateLimit = {
  rateLimit: {
    max: env.AUTH_RATE_LIMIT_MAX_PER_MINUTE,
    timeWindow: "1 minute",
  },
};

export async function authRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const tags = ["Auth"];

  /**
   * A second login limit keyed by the target email, so guessing one
   * account's password from many IPs is throttled too (QA-13).
   */
  const emailLimiter = fastify.createRateLimit({
    max: env.AUTH_RATE_LIMIT_MAX_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) =>
      `login-email:${(req.body as { email?: string } | undefined)?.email ?? ""}`,
  });
  const limitLoginByEmail = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const result = await emailLimiter(request);
    if (!result.isAllowed && result.isExceeded) {
      reply.header("retry-after", String(result.ttlInSeconds));
      throw new TooManyRequestsError(
        "Too many login attempts for this account. Please try again later.",
      );
    }
  };

  // Public credential routes
  app.post(
    "/register",
    {
      schema: {
        tags,
        body: registerUserSchema,
        response: authResponses.register,
      },
      config: authRateLimit,
    },
    authController.register,
  );
  app.post<{ Body: LoginUserInput }>(
    "/login",
    {
      schema: { tags, body: loginUserSchema, response: authResponses.login },
      config: authRateLimit,
      preHandler: [limitLoginByEmail],
    },
    authController.login,
  );
  app.post(
    "/refresh-token",
    {
      schema: {
        tags,
        body: refreshTokenSchema,
        response: authResponses.refresh,
      },
      config: authRateLimit,
    },
    authController.refreshToken,
  );
  app.post(
    "/logout",
    {
      schema: { tags, body: logoutSchema, response: authResponses.noContent },
      config: authRateLimit,
    },
    authController.logout,
  );
  app.post(
    "/mfa/login",
    {
      schema: { tags, body: mfaLoginSchema, response: authResponses.session },
      config: authRateLimit,
    },
    authController.verifyMfaLogin,
  );
  app.post(
    "/mfa/recovery-login",
    {
      schema: {
        tags,
        body: mfaRecoveryLoginSchema,
        response: authResponses.recoveryLogin,
      },
      config: authRateLimit,
    },
    authController.loginWithRecoveryCode,
  );

  // Authenticated routes. Those an admin needs to enrol in MFA are allowed
  // before the session is MFA-verified.
  const enrolment = { allowAdminWithoutMfa: true };

  app.get(
    "/me",
    {
      schema: { tags, response: authResponses.me },
      config: enrolment,
      preHandler: [authenticateToken],
    },
    authController.me,
  );
  app.post<{ Body: SetupMfaInput }>(
    "/mfa/setup",
    {
      schema: { tags, body: setupMfaSchema, response: authResponses.setupMfa },
      config: enrolment,
      preHandler: [authenticateToken],
    },
    authController.setupMfa,
  );
  app.post<{ Body: VerifyMfaInput }>(
    "/mfa/verify",
    {
      schema: {
        tags,
        body: verifyMfaSchema,
        response: authResponses.verifyMfa,
      },
      config: enrolment,
      preHandler: [authenticateToken],
    },
    authController.verifyAndEnableMfa,
  );
  app.post<{ Body: DisableMfaInput }>(
    "/mfa/disable",
    {
      schema: {
        tags,
        body: disableMfaSchema,
        response: authResponses.disableMfa,
      },
      preHandler: [authenticateToken],
    },
    authController.disableMfa,
  );
  app.post(
    "/logout-all",
    {
      schema: { tags, response: authResponses.noContent },
      config: enrolment,
      preHandler: [authenticateToken],
    },
    authController.logoutAll,
  );
}
