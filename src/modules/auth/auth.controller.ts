import { FastifyRequest, FastifyReply } from "fastify";
import { authService, AuthService, RequestContext } from "./auth.service.js";
import { identityService, IdentityService } from "./identity.service.js";
import type {
  ChangePasswordInput,
  DisableMfaInput,
  ForgotPasswordInput,
  ResetPasswordInput,
  VerifyEmailInput,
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
  constructor(
    private service: AuthService = authService,
    private identity: IdentityService = identityService,
  ) {}

  verifyEmail = async (
    request: FastifyRequest<{ Body: VerifyEmailInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.identity.verifyEmail(
      request.body.token,
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Email address verified",
      data: result,
      correlationId: request.correlationId,
    });
  };

  resendVerification = async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await this.identity.resendVerification(
      request.user!.userId,
      contextOf(request),
    );
    return reply.status(202).send({
      success: true,
      message: result.sent
        ? "A new verification link is on its way"
        : "We could not send the email right now. Please try again shortly.",
      data: result,
      correlationId: request.correlationId,
    });
  };

  forgotPassword = async (
    request: FastifyRequest<{ Body: ForgotPasswordInput }>,
    reply: FastifyReply,
  ) => {
    await this.identity.forgotPassword(request.body.email, contextOf(request));
    // The same answer whether or not the account exists.
    return reply.status(202).send({
      success: true,
      message:
        "If an account exists for this address, we have emailed a link to reset the password.",
      data: {},
      correlationId: request.correlationId,
    });
  };

  resetPassword = async (
    request: FastifyRequest<{ Body: ResetPasswordInput }>,
    reply: FastifyReply,
  ) => {
    await this.identity.resetPassword(request.body, contextOf(request));
    return reply.status(200).send({
      success: true,
      message: "Password updated. Sign in with your new password.",
      data: {},
      correlationId: request.correlationId,
    });
  };

  changePassword = async (
    request: FastifyRequest<{ Body: ChangePasswordInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.identity.changePassword(
      request.user!.userId,
      request.body,
      request.user!.mfaVerified,
      contextOf(request),
    );
    return reply.status(200).send({
      success: true,
      message: "Password changed. Other devices were signed out.",
      data: result,
      correlationId: request.correlationId,
    });
  };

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
