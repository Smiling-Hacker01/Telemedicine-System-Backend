import { FastifyRequest, FastifyReply } from "fastify";
import { authService, AuthService, RequestContext } from "./auth.service.js";
import type {
  DisableMfaInput,
  LoginUserInput,
  LogoutInput,
  MfaLoginInput,
  MfaRecoveryLoginInput,
  RefreshTokenInput,
  RegisterUserInput,
  SetupMfaInput,
  VerifyMfaInput,
} from "./auth.schemas.js";

function contextOf(request: FastifyRequest): RequestContext {
  return {
    ip: request.ip,
    userAgent: request.headers["user-agent"],
    correlationId: request.correlationId,
  };
}

export class AuthController {
  constructor(private service: AuthService = authService) {}

  register = async (
    request: FastifyRequest<{ Body: RegisterUserInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.register(
      request.body,
      contextOf(request),
    );
    return reply.status(201).send({
      success: true,
      message: "Account registered successfully",
      data: result,
      correlationId: request.correlationId,
    });
  };

  login = async (
    request: FastifyRequest<{ Body: LoginUserInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.login(request.body, contextOf(request));
    return reply.status(200).send({
      success: true,
      message: result.mfaRequired
        ? "MFA authentication challenge required"
        : "Login successful",
      data: result,
      correlationId: request.correlationId,
    });
  };

  verifyMfaLogin = async (
    request: FastifyRequest<{ Body: MfaLoginInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.verifyMfaLogin(
      request.body,
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message: "MFA verification successful",
      data: result,
      correlationId: request.correlationId,
    });
  };

  loginWithRecoveryCode = async (
    request: FastifyRequest<{ Body: MfaRecoveryLoginInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.loginWithRecoveryCode(
      request.body,
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Recovery code login successful",
      data: result,
      correlationId: request.correlationId,
    });
  };

  setupMfa = async (
    request: FastifyRequest<{ Body: SetupMfaInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.setupMfa(
      request.user!.userId,
      request.body ?? {},
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message:
        "MFA setup started. Add the secret to your authenticator app, then confirm with /auth/mfa/verify.",
      data: result,
      correlationId: request.correlationId,
    });
  };

  verifyAndEnableMfa = async (
    request: FastifyRequest<{ Body: VerifyMfaInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.verifyAndEnableMfa(
      request.user!.userId,
      request.body,
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message:
        "MFA is enabled. Store the recovery codes safely: they are shown only once.",
      data: result,
      correlationId: request.correlationId,
    });
  };

  disableMfa = async (
    request: FastifyRequest<{ Body: DisableMfaInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.disableMfa(
      request.user!.userId,
      request.body,
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message: "MFA has been disabled",
      data: result,
      correlationId: request.correlationId,
    });
  };

  refreshToken = async (
    request: FastifyRequest<{ Body: RefreshTokenInput }>,
    reply: FastifyReply,
  ) => {
    const tokens = await this.service.refreshToken(
      request.body.refreshToken,
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Tokens refreshed successfully",
      data: { tokens },
      correlationId: request.correlationId,
    });
  };

  logout = async (
    request: FastifyRequest<{ Body: LogoutInput }>,
    reply: FastifyReply,
  ) => {
    await this.service.logout(request.body.refreshToken, contextOf(request));
    return reply.status(204).send();
  };

  logoutAll = async (request: FastifyRequest, reply: FastifyReply) => {
    await this.service.logoutAll(request.user!.userId, contextOf(request));
    return reply.status(204).send();
  };

  me = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await this.service.getCurrentUser(request.user!.userId);
    return reply.status(200).send({
      success: true,
      data: { user },
      correlationId: request.correlationId,
    });
  };
}

export const authController = new AuthController();
