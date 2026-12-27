/**
 * Deep redaction of secrets and PHI for audit metadata and log lines (QA-47).
 *
 * Walks plain objects and arrays to a bounded depth, replacing the value of
 * any sensitive key. Built for untrusted shapes: circular references and
 * very deep nesting are cut off instead of crashing or stalling the caller.
 */

export const REDACTED = "[REDACTED]";
export const CIRCULAR = "[CIRCULAR]";
export const TRUNCATED = "[TRUNCATED]";

/** Deepest level walked; anything below is replaced by TRUNCATED. */
export const MAX_REDACTION_DEPTH = 8;

/** Keys redacted wherever they appear (compared case-insensitively). */
const EXACT_KEYS = new Set(
  [
    "authorization",
    "cookie",
    "set-cookie",
    "x-idempotency-key",
    "x-divish-signature",
    "x-razorpay-signature",
    "api-key",
    "mfaRecoveryCodes",
    "recoveryCode",
    "recoveryCodes",
    "mfaTicket",
    "otp",
    "totp",
    "cardDetails",
    "cardNumber",
    "cvv",
    // PHI
    "diagnosis",
    "medications",
    "advice",
    "amendmentReason",
    "notes",
    "clinicalNotes",
    "symptoms",
    "currentMedicines",
    "allergies",
  ].map((k) => k.toLowerCase()),
);

/**
 * Any key containing one of these is redacted: password, passwordHash,
 * currentPassword, accessToken, refreshToken, tokens, mfaSecret,
 * mfaPendingSecret, webhookSecret, ...
 */
const KEY_FRAGMENTS = ["password", "secret", "token"];

export function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase();
  return EXACT_KEYS.has(k) || KEY_FRAGMENTS.some((f) => k.includes(f));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns a redacted copy of `value`. Only plain objects and arrays are
 * walked; other objects (Date, Error, Buffer, Decimal, streams, request
 * objects) are returned as they are, so serialisers further down still see
 * them. The input is never mutated.
 */
export function redactSensitive<T>(
  value: T,
  maxDepth = MAX_REDACTION_DEPTH,
): T {
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (Array.isArray(node) || isPlainObject(node)) {
      if (seen.has(node)) return CIRCULAR;
      if (depth >= maxDepth) return TRUNCATED;
      seen.add(node);
      let out: unknown;
      if (Array.isArray(node)) {
        out = node.map((item) => walk(item, depth + 1));
      } else {
        const obj: Record<string, unknown> = {};
        for (const [key, child] of Object.entries(node)) {
          obj[key] = isSensitiveKey(key) ? REDACTED : walk(child, depth + 1);
        }
        out = obj;
      }
      // Siblings may share a reference; only an ancestor makes it circular.
      seen.delete(node);
      return out;
    }
    return node;
  };

  return walk(value, 0) as T;
}
