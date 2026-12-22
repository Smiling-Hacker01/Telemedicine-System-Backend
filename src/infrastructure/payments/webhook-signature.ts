import crypto from "crypto";

/**
 * Payment webhook signatures (QA-22, decision D6).
 *
 * Header: `x-amrutam-signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`
 * Signed bytes: `${t}.` followed by the raw request body, exactly as received.
 *
 * Several `v1=` entries may be present (one per active secret while a secret
 * is being rotated); the signature is valid if any of them matches. The
 * timestamp must be within the tolerance of the server clock, which stops an
 * old, captured request from being replayed.
 */

export const SIGNATURE_HEADER = "x-amrutam-signature";

export type SignatureCheck =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "missing" | "malformed" | "stale" | "mismatch" };

const HEX_SHA256 = /^[0-9a-f]{64}$/;

function hmac(secret: string, timestamp: number, raw: Buffer): Buffer {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(raw)
    .digest();
}

/** Builds the header value for `raw` (used by tests and the sandbox). */
export function signWebhookPayload(
  raw: Buffer | string,
  secret: string,
  timestamp = Math.floor(Date.now() / 1000),
): string {
  const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  return `t=${timestamp},v1=${hmac(secret, timestamp, bytes).toString("hex")}`;
}

export function parseSignatureHeader(
  header: string,
): { timestamp: number; signatures: string[] } | null {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") {
      if (timestamp !== undefined || !/^\d{1,12}$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === "v1") {
      if (!HEX_SHA256.test(value)) return null;
      signatures.push(value);
    }
    // Unknown keys (future schemes) are ignored.
  }
  if (timestamp === undefined || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export function verifyWebhookSignature(params: {
  raw: Buffer;
  header: string | string[] | undefined;
  secret: string;
  toleranceSec: number;
  nowSec?: number;
}): SignatureCheck {
  const { raw, header, secret, toleranceSec } = params;
  if (header === undefined || header === "") {
    return { ok: false, reason: "missing" };
  }
  if (Array.isArray(header)) return { ok: false, reason: "malformed" };
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, reason: "malformed" };

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) {
    return { ok: false, reason: "stale" };
  }

  const expected = hmac(secret, parsed.timestamp, raw);
  const matched = parsed.signatures.some((sig) =>
    crypto.timingSafeEqual(expected, Buffer.from(sig, "hex")),
  );
  return matched
    ? { ok: true, timestamp: parsed.timestamp }
    : { ok: false, reason: "mismatch" };
}
