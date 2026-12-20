import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { authController } from "./auth.controller.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import {
  loginUserSchema,
  mfaLoginSchema,
  mfaRecoveryLoginSchema,
  refreshTokenSchema,
  registerUserSchema,
  verifyMfaSchema,
  type VerifyMfaInput,
} from "./auth.schemas.js";

export async function authRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const tags = ["Auth"];

  // Public auth routes
  app.post(
    "/register",
    { schema: { tags, body: registerUserSchema } },
    authController.register,
  );
  app.post(
    "/login",
    { schema: { tags, body: loginUserSchema } },
    authController.login,
  );
  app.post(
    "/refresh-token",
    { schema: { tags, body: refreshTokenSchema } },
    authController.refreshToken,
  );
  app.post(
    "/mfa/login",
    { schema: { tags, body: mfaLoginSchema } },
    authController.verifyMfaLogin,
  );
  app.post(
    "/mfa/recovery-login",
    { schema: { tags, body: mfaRecoveryLoginSchema } },
    authController.loginWithRecoveryCode,
  );

  // Authenticated user routes
  app.post(
    "/mfa/setup",
    { schema: { tags }, preHandler: [authenticateToken] },
    authController.setupMfa,
  );
  app.post<{ Body: VerifyMfaInput }>(
    "/mfa/verify",
    {
      schema: { tags, body: verifyMfaSchema },
      preHandler: [authenticateToken],
    },
    authController.verifyAndEnableMfa,
  );
  app.get(
    "/me",
    { schema: { tags }, preHandler: [authenticateToken] },
    authController.me,
  );
}
