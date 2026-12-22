export class AppError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: string;
  public readonly details?: unknown;
  public readonly isOperational: boolean;

  constructor(
    statusCode: number,
    errorCode: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "VALIDATION_ERROR", message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Authentication required") {
    super(401, "UNAUTHORIZED", message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Access forbidden: Insufficient permissions") {
    super(403, "FORBIDDEN", message);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, identifier?: string) {
    const msg = identifier
      ? `${resource} with identifier '${identifier}' was not found`
      : `${resource} not found`;
    super(404, "NOT_FOUND", msg);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(409, "CONFLICT", message, details);
  }
}

export class ConcurrencyConflictError extends AppError {
  constructor(
    message = "The requested slot or resource was modified by another concurrent transaction. Please retry.",
  ) {
    super(409, "CONCURRENCY_CONFLICT", message);
  }
}

export class UnprocessableEntityError extends AppError {
  constructor(message: string, details?: unknown) {
    super(422, "UNPROCESSABLE_ENTITY", message, details);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message = "Rate limit exceeded. Please try again later.") {
    // Same code the rate-limit plugin produces, so clients handle one value.
    super(429, "RATE_LIMIT_EXCEEDED", message);
  }
}

export class InternalServerError extends AppError {
  constructor(message = "An unexpected internal error occurred") {
    super(500, "INTERNAL_SERVER_ERROR", message);
  }
}

/** The route needs a session that completed MFA (admins always do). */
export class MfaRequiredError extends AppError {
  constructor(
    message = "This action requires a session verified with multi-factor authentication",
  ) {
    super(403, "MFA_REQUIRED", message);
  }
}

export class AccountDisabledError extends AppError {
  constructor(message = "This account has been disabled") {
    super(403, "ACCOUNT_DISABLED", message);
  }
}

export class AccountLockedError extends AppError {
  constructor(message: string) {
    super(403, "ACCOUNT_LOCKED", message);
  }
}

/** A dependency needed to answer safely (e.g. Redis for MFA counters) is down. */
export class ServiceUnavailableError extends AppError {
  constructor(message = "A required service is temporarily unavailable") {
    super(503, "SERVICE_UNAVAILABLE", message);
  }
}

export class DoctorNotVerifiedError extends AppError {
  constructor(
    message = "This doctor is not yet verified and cannot accept bookings",
  ) {
    super(409, "DOCTOR_NOT_VERIFIED", message);
  }
}

/** The doctor's account is deactivated: they take no new appointments. */
export class DoctorUnavailableError extends AppError {
  constructor(message = "This doctor is not accepting appointments") {
    super(409, "DOCTOR_UNAVAILABLE", message);
  }
}

export type RescheduleRefusal =
  | "NOT_SCHEDULED"
  | "TOO_LATE"
  | "LIMIT_REACHED"
  | "SAME_SLOT"
  | "DIFFERENT_DOCTOR";

/** The booking can't be moved (decision D10); `errors.reason` in the reply says why. */
export class RescheduleNotAllowedError extends AppError {
  constructor(reason: RescheduleRefusal, message: string) {
    super(409, "RESCHEDULE_NOT_ALLOWED", message, { reason });
  }
}

export class DoctorProfileRequiredError extends AppError {
  constructor(message = "Create your doctor profile first") {
    super(404, "DOCTOR_PROFILE_REQUIRED", message);
  }
}

export class SlotUnavailableError extends AppError {
  constructor(
    message = "This slot is no longer available. Please choose another.",
  ) {
    super(409, "SLOT_UNAVAILABLE", message);
  }
}

export class InvalidStateTransitionError extends AppError {
  constructor(message: string) {
    super(409, "INVALID_STATE_TRANSITION", message);
  }
}

export class IdempotencyInProgressError extends AppError {
  constructor(
    message = "A request with this Idempotency-Key is still being processed. Retry shortly.",
  ) {
    super(409, "IDEMPOTENCY_IN_PROGRESS", message);
  }
}

/** A body that passed authentication but is not valid JSON. */
export class MalformedBodyError extends AppError {
  constructor(message = "The request body is not valid JSON") {
    super(400, "MALFORMED_JSON_BODY", message);
  }
}

export class PaymentHoldExpiredError extends AppError {
  constructor(
    message = "The time to pay for this booking has run out. Please book again.",
  ) {
    super(409, "PAYMENT_HOLD_EXPIRED", message);
  }
}

/**
 * Stored PHI could not be decrypted (tampered ciphertext or wrong key). The
 * record is withheld rather than served partially; the event is audited.
 */
export class PrescriptionIntegrityError extends AppError {
  constructor(
    message = "This prescription failed its integrity check and cannot be shown. The incident has been recorded.",
  ) {
    super(409, "PRESCRIPTION_INTEGRITY_FAILURE", message);
  }
}

/** Prescriptions can be amended for a while after they were issued (D12). */
export class AmendmentWindowClosedError extends AppError {
  constructor(message: string) {
    super(409, "AMENDMENT_WINDOW_CLOSED", message);
  }
}

/** Someone tried to amend a version that is no longer the latest. */
export class PrescriptionSupersededError extends AppError {
  constructor(
    message = "A newer version of this prescription exists. Reload it and amend that one.",
  ) {
    super(409, "PRESCRIPTION_SUPERSEDED", message);
  }
}

/** The payment is not in a state that allows a refund. */
export class PaymentNotRefundableError extends AppError {
  constructor(message: string) {
    super(409, "PAYMENT_NOT_REFUNDABLE", message);
  }
}

/** The invoice is still being made; try again in a moment. */
export class InvoiceNotReadyError extends AppError {
  constructor(
    message = "The invoice is being prepared. Try again in a moment.",
  ) {
    super(409, "INVOICE_NOT_READY", message);
  }
}

/** What is owed to the doctor is not the amount that was transferred. */
export class PayoutMismatchError extends AppError {
  constructor(message: string, owed: string) {
    super(409, "PAYOUT_MISMATCH", message, { owed });
  }
}

/** Clinical notes are editable while IN_PROGRESS and for a while after COMPLETED (D7). */
export class ConsultationNotesLockedError extends AppError {
  constructor(message: string) {
    super(409, "CONSULTATION_NOTES_LOCKED", message);
  }
}

/**
 * The call, chat or file sharing of a consultation is not open now;
 * `errors.reason` in the reply says why (Phase 11).
 */
export class ConsultationNotOpenError extends AppError {
  constructor(reason: string, message: string) {
    super(409, "CONSULTATION_NOT_OPEN", message, { reason });
  }
}

/** A plain HTTP request to a WebSocket path. */
export class UpgradeRequiredError extends AppError {
  constructor(message = "Open this address with a WebSocket client") {
    super(426, "UPGRADE_REQUIRED", message);
  }
}

/** The pre-visit form can only be sent before the consultation starts. */
export class IntakeClosedError extends AppError {
  constructor(message: string) {
    super(409, "INTAKE_CLOSED", message);
  }
}

export class IntakeAlreadySubmittedError extends AppError {
  constructor(message = "The intake form was already submitted") {
    super(409, "INTAKE_ALREADY_SUBMITTED", message);
  }
}

/** Stored health data that fails decryption is withheld, not served in part. */
export class RecordIntegrityError extends AppError {
  constructor(
    message = "This record failed its integrity check and cannot be shown. The incident has been recorded.",
  ) {
    super(409, "RECORD_INTEGRITY_FAILURE", message);
  }
}

/** The upload URL was used, but no bytes have arrived yet (Phase 8). */
export class UploadIncompleteError extends AppError {
  constructor(message = "The file has not been uploaded yet") {
    super(409, "UPLOAD_INCOMPLETE", message);
  }
}

/** The uploaded bytes failed the type or size checks and were deleted. */
export class FileRejectedError extends AppError {
  constructor(message: string) {
    super(422, "FILE_REJECTED", message);
  }
}

/** The file exists but is not (or no longer) usable in its current state. */
export class FileStateError extends AppError {
  constructor(message: string) {
    super(409, "FILE_NOT_AVAILABLE", message);
  }
}

/** The action needs a verified email address (Phase 9). */
export class EmailNotVerifiedError extends AppError {
  constructor(
    message = "Verify your email address first. Use the link we emailed you, or ask for a new one at /auth/verify-email/resend.",
  ) {
    super(403, "EMAIL_NOT_VERIFIED", message);
  }
}

/** A single-use emailed token is unknown, used or expired (Phase 9). */
export class InvalidActionTokenError extends AppError {
  constructor(
    message = "This link is invalid or has expired. Request a new one.",
  ) {
    super(400, "INVALID_OR_EXPIRED_TOKEN", message);
  }
}

/** The new password is one of the account's recent passwords (decision D9). */
export class PasswordReusedError extends AppError {
  constructor(message: string) {
    super(400, "PASSWORD_REUSED", message);
  }
}

/** A doctor's verification request is not in a state that allows the action. */
export class VerificationRequestStateError extends AppError {
  constructor(message: string) {
    super(409, "VERIFICATION_REQUEST_STATE", message);
  }
}

/**
 * A review cannot be written or changed in the state it is in (Phase 13):
 * the consultation is not completed, it was already reviewed, the 7-day
 * edit window has closed, or an administrator hid the review.
 */
export class ReviewStateError extends AppError {
  constructor(
    code:
      | "REVIEW_NOT_ALLOWED"
      | "REVIEW_EXISTS"
      | "REVIEW_EDIT_WINDOW_CLOSED"
      | "REVIEW_HIDDEN",
    message: string,
  ) {
    super(409, code, message);
  }
}
