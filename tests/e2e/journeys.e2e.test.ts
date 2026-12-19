/**
 * End-to-end journeys (plan Section 5). Each journey uses only the public HTTP
 * API. They are filled in as the phases that enable them land, and must stay
 * green from then on.
 */
import { describe, it } from "vitest";

describe("E2E journeys", () => {
  it.todo(
    "J1 patient happy path: register → search → book → pay (sandbox) → consult → prescription → read with signatureValid",
  );
  it.todo(
    "J2 cancel and rebook: book → pay → cancel → refund pending → refund processed → second patient books the same slot",
  );
  it.todo(
    "J3 abandoned payment: book → no payment → hold expires (fake clock) → slot free → rebook",
  );
  it.todo(
    "J4 doctor onboarding: register → verify email → profile → submit credentials → admin approves → badge → visible in search",
  );
  it.todo(
    "J5 MFA lifecycle: enable → logout → ticket rejected as Bearer → TOTP login → recovery login → code reuse rejected → refresh rotation → reuse detection",
  );
  it.todo(
    "J6 attacker suite: self-register ADMIN, ticket as Bearer, cross-patient reads, webhook replay, cross-user idempotency key",
  );
});
