import crypto from "crypto";

/**
 * MFA recovery codes: 10 characters from the Crockford base32 alphabet
 * (no I, L, O, U), shown as `XXXXX-XXXXX`, about 50 bits each. Only the
 * SHA-256 digest of the normalised code is stored. The SQL data migration
 * `auth_hardening` uses the same normalisation.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const RECOVERY_CODE_COUNT = 10;

/** Upper-case, alphanumerics only: `ab12-cd34 ` and `AB12CD34` are equal. */
export function normalizeRecoveryCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashRecoveryCode(input: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizeRecoveryCode(input), "utf8")
    .digest("hex");
}

function randomCode(): string {
  let out = "";
  for (let i = 0; i < 10; i++) {
    out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  }
  return `${out.slice(0, 5)}-${out.slice(5)}`;
}

/** Fresh plaintext codes (shown once) and the digests to store. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): {
  codes: string[];
  hashes: string[];
} {
  const codes = new Set<string>();
  while (codes.size < count) codes.add(randomCode());
  const list = [...codes];
  return { codes: list, hashes: list.map(hashRecoveryCode) };
}
