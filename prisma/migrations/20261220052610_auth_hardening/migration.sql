-- AlterTable
ALTER TABLE "users" ADD COLUMN     "mfaPendingSecret" TEXT,
ADD COLUMN     "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "familyId" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "mfaVerified" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "revokedAt" TIMESTAMPTZ(6),
    "replacedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ipAddress" VARCHAR(45),
    "userAgent" VARCHAR(500),

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_tokenHash_key" ON "refresh_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "refresh_tokens_userId_idx" ON "refresh_tokens"("userId");

-- CreateIndex
CREATE INDEX "refresh_tokens_familyId_idx" ON "refresh_tokens"("familyId");

-- CreateIndex
CREATE INDEX "refresh_tokens_expiresAt_idx" ON "refresh_tokens"("expiresAt");

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Data: recovery codes were stored in plaintext. Replace each code with the
-- SHA-256 hex digest of its normalised form (upper-case, alphanumerics only),
-- matching hashRecoveryCode() in src/shared/security/recovery-codes.ts.
-- Values that are already 64-char hex digests are left untouched.
UPDATE "users"
SET "mfaRecoveryCodes" = ARRAY(
  SELECT CASE
           WHEN code ~ '^[0-9a-f]{64}$' THEN code
           ELSE encode(sha256(convert_to(upper(regexp_replace(code, '[^A-Za-z0-9]', '', 'g')), 'UTF8')), 'hex')
         END
  FROM unnest("mfaRecoveryCodes") AS code
)
WHERE cardinality("mfaRecoveryCodes") > 0;

-- Data: a secret written by an unfinished setup (MFA never enabled) becomes
-- the pending secret; it never had usable recovery codes.
UPDATE "users"
SET "mfaPendingSecret" = "mfaSecret",
    "mfaSecret" = NULL,
    "mfaRecoveryCodes" = '{}'
WHERE "mfaEnabled" = false AND "mfaSecret" IS NOT NULL;
