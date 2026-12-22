-- Phase 5: PHI protection.

-- The doctor's clinical notes live apart from the patient's booking notes, so
-- writing one never overwrites the other. Both columns hold AES-256-GCM
-- ciphertext (`iv:authTag:ciphertext`); existing plaintext `notes` values are
-- encrypted by scripts/migrations/encrypt-consultation-notes.ts.
ALTER TABLE "consultations" ADD COLUMN "clinicalNotes" TEXT,
ADD COLUMN "clinicalNotesUpdatedAt" TIMESTAMPTZ(6);

-- Prescription signature scheme. Rows written before this migration carry the
-- old (v1) signature, which is no longer verified: they read as
-- signatureValid=false until re-issued. New rows must state their version, so
-- the column has no default.
ALTER TABLE "prescriptions" ADD COLUMN "signatureVersion" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "prescriptions" ALTER COLUMN "signatureVersion" DROP DEFAULT;
