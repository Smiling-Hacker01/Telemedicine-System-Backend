import * as OTPAuth from "otpauth";
import { env } from "../../config/environment.js";
import { encryptData, decryptData } from "./crypto.js";

export interface GeneratedMfaSecret {
  secretBase32: string;
  encryptedSecret: string;
  uri: string;
}

/**
 * Generates a new RFC 6238 TOTP secret and its otpauth:// URI. Recovery codes
 * are generated separately (recovery-codes.ts) when enrolment is confirmed.
 */
export function generateMfaSecret(email: string): GeneratedMfaSecret {
  const secret = new OTPAuth.Secret({ size: 20 });
  const secretBase32 = secret.base32;

  const totp = new OTPAuth.TOTP({
    issuer: env.MFA_APP_NAME,
    label: email,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: secret,
  });

  const uri = totp.toString();
  const encryptedSecret = encryptData(secretBase32, env.MFA_ENCRYPTION_KEY);

  return {
    secretBase32,
    encryptedSecret,
    uri,
  };
}

/**
 * Validates a user-supplied 6-digit TOTP token against the encrypted secret
 */
export function verifyMfaToken(
  token: string,
  encryptedSecret: string,
): boolean {
  try {
    const secretBase32 = decryptData(encryptedSecret, env.MFA_ENCRYPTION_KEY);
    const totp = new OTPAuth.TOTP({
      issuer: env.MFA_APP_NAME,
      algorithm: "SHA1",
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secretBase32),
    });

    // delta === null if invalid; returns integer difference in time steps (e.g. 0, -1, 1)
    const delta = totp.validate({ token, window: 1 });
    return delta !== null;
  } catch {
    return false;
  }
}
