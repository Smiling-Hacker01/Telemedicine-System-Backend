/**
 * Consultation notes at rest (QA-39): the patient's booking `notes` and the
 * doctor's `clinicalNotes` are stored as AES-256-GCM ciphertext in the same
 * `iv:authTag:ciphertext` format as prescriptions.
 */
import { decryptData, encryptData } from "../../shared/security/crypto.js";
import { logger } from "../../config/logger.js";

/** The stored format written by `encryptData` (all hex). */
export const ENCRYPTED_VALUE = /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]*$/;

export function isEncryptedValue(value: string): boolean {
  return ENCRYPTED_VALUE.test(value);
}

/** Encrypts a note for storage; absent stays absent. */
export function sealNote(plain: string): string;
export function sealNote(
  plain: string | null | undefined,
): string | null | undefined;
export function sealNote(
  plain: string | null | undefined,
): string | null | undefined {
  return plain === null || plain === undefined ? plain : encryptData(plain);
}

/**
 * Decrypts a stored note. A value that is not ciphertext (written before the
 * migration script ran) or that fails authentication is withheld, never
 * served raw: the reader gets `null` and the event is logged with the
 * consultation id so it can be repaired.
 */
export function openNote(
  stored: string | null,
  where: { consultationId: string; field: "notes" | "clinicalNotes" },
): string | null {
  if (stored === null) return null;
  if (!isEncryptedValue(stored)) {
    logger.error(
      where,
      "Unencrypted consultation note withheld; run scripts/migrations/encrypt-consultation-notes.ts",
    );
    return null;
  }
  try {
    return decryptData(stored);
  } catch {
    logger.error(where, "Consultation note failed decryption and was withheld");
    return null;
  }
}
