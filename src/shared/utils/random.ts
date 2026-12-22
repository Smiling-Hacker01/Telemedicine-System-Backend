import crypto from "crypto";

/** Crockford base32: digits and upper-case letters without I, L, O, U. */
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `length` characters chosen uniformly with a CSPRNG. */
export function randomCrockford(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CROCKFORD_ALPHABET[crypto.randomInt(CROCKFORD_ALPHABET.length)];
  }
  return out;
}
