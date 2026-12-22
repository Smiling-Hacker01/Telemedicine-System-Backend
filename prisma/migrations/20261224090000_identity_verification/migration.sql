-- CreateEnum
CREATE TYPE "Gender" AS ENUM ('MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_TO_SAY');

-- CreateEnum
CREATE TYPE "BloodGroup" AS ENUM ('A_POSITIVE', 'A_NEGATIVE', 'B_POSITIVE', 'B_NEGATIVE', 'AB_POSITIVE', 'AB_NEGATIVE', 'O_POSITIVE', 'O_NEGATIVE');

-- CreateEnum
CREATE TYPE "UserTokenPurpose" AS ENUM ('EMAIL_VERIFICATION', 'PASSWORD_RESET');

-- CreateEnum
CREATE TYPE "VerificationRequestStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED');

-- AlterTable: free-text profile fields become validated enums. Existing
-- values are converted where they are recognisable and cleared otherwise
-- (nothing is deployed; the seed used "Male"/"Female" and "B+"/"O+").
ALTER TABLE "profiles"
  ADD COLUMN "emergencyContactName" VARCHAR(100),
  ADD COLUMN "emergencyContactPhone" VARCHAR(20),
  ADD COLUMN "gender_new" "Gender",
  ADD COLUMN "bloodGroup_new" "BloodGroup";

UPDATE "profiles" SET
  "gender_new" = CASE upper(trim("gender"))
    WHEN 'MALE' THEN 'MALE'::"Gender"
    WHEN 'M' THEN 'MALE'::"Gender"
    WHEN 'FEMALE' THEN 'FEMALE'::"Gender"
    WHEN 'F' THEN 'FEMALE'::"Gender"
    WHEN 'OTHER' THEN 'OTHER'::"Gender"
    ELSE NULL END,
  "bloodGroup_new" = CASE upper(replace("bloodGroup", ' ', ''))
    WHEN 'A+' THEN 'A_POSITIVE'::"BloodGroup"
    WHEN 'A-' THEN 'A_NEGATIVE'::"BloodGroup"
    WHEN 'B+' THEN 'B_POSITIVE'::"BloodGroup"
    WHEN 'B-' THEN 'B_NEGATIVE'::"BloodGroup"
    WHEN 'AB+' THEN 'AB_POSITIVE'::"BloodGroup"
    WHEN 'AB-' THEN 'AB_NEGATIVE'::"BloodGroup"
    WHEN 'O+' THEN 'O_POSITIVE'::"BloodGroup"
    WHEN 'O-' THEN 'O_NEGATIVE'::"BloodGroup"
    ELSE NULL END,
  "emergencyContactPhone" = CASE
    WHEN "emergencyContact" ~ '^\+?[0-9][0-9 -]{6,18}$' THEN "emergencyContact"
    ELSE NULL END,
  "address" = left("address", 500);

ALTER TABLE "profiles"
  DROP COLUMN "gender",
  DROP COLUMN "bloodGroup",
  DROP COLUMN "emergencyContact";
ALTER TABLE "profiles" RENAME COLUMN "gender_new" TO "gender";
ALTER TABLE "profiles" RENAME COLUMN "bloodGroup_new" TO "bloodGroup";
ALTER TABLE "profiles" ALTER COLUMN "address" SET DATA TYPE VARCHAR(500);

-- CreateTable
CREATE TABLE "user_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "purpose" "UserTokenPurpose" NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "usedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "password_history" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "passwordHash" VARCHAR(255) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_verification_requests" (
    "id" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "status" "VerificationRequestStatus" NOT NULL DEFAULT 'DRAFT',
    "registrationCouncil" VARCHAR(200),
    "registrationYear" INTEGER,
    "licenseNumber" VARCHAR(100),
    "licenseFileId" UUID,
    "degreeFileId" UUID,
    "governmentIdFileId" UUID,
    "submittedAt" TIMESTAMPTZ(6),
    "reviewedById" UUID,
    "reviewedAt" TIMESTAMPTZ(6),
    "rejectionReason" VARCHAR(1000),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "doctor_verification_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_tokens_tokenHash_key" ON "user_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "user_tokens_userId_purpose_idx" ON "user_tokens"("userId", "purpose");

-- CreateIndex
CREATE INDEX "user_tokens_expiresAt_idx" ON "user_tokens"("expiresAt");

-- CreateIndex
CREATE INDEX "password_history_userId_createdAt_idx" ON "password_history"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "doctor_verification_requests_doctorId_createdAt_idx" ON "doctor_verification_requests"("doctorId", "createdAt");

-- CreateIndex
CREATE INDEX "doctor_verification_requests_status_submittedAt_idx" ON "doctor_verification_requests"("status", "submittedAt");

-- AddForeignKey
ALTER TABLE "user_tokens" ADD CONSTRAINT "user_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_history" ADD CONSTRAINT "password_history_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_verification_requests" ADD CONSTRAINT "doctor_verification_requests_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_verification_requests" ADD CONSTRAINT "doctor_verification_requests_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_verification_requests" ADD CONSTRAINT "doctor_verification_requests_licenseFileId_fkey" FOREIGN KEY ("licenseFileId") REFERENCES "file_uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_verification_requests" ADD CONSTRAINT "doctor_verification_requests_degreeFileId_fkey" FOREIGN KEY ("degreeFileId") REFERENCES "file_uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_verification_requests" ADD CONSTRAINT "doctor_verification_requests_governmentIdFileId_fkey" FOREIGN KEY ("governmentIdFileId") REFERENCES "file_uploads"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- At most one open (DRAFT or SUBMITTED) verification request per doctor, so
-- two concurrent "create" or "resubmit" calls cannot both succeed.
CREATE UNIQUE INDEX "doctor_verification_requests_one_open_per_doctor"
  ON "doctor_verification_requests"("doctorId")
  WHERE "status" IN ('DRAFT', 'SUBMITTED');

-- A submitted or reviewed request always has everything the reviewer needs.
ALTER TABLE "doctor_verification_requests"
  ADD CONSTRAINT "doctor_verification_requests_complete_when_submitted" CHECK (
    "status" = 'DRAFT' OR (
      "registrationCouncil" IS NOT NULL AND "registrationYear" IS NOT NULL
      AND "licenseNumber" IS NOT NULL AND "submittedAt" IS NOT NULL
    )
  ),
  ADD CONSTRAINT "doctor_verification_requests_reviewed" CHECK (
    "status" NOT IN ('APPROVED', 'REJECTED') OR "reviewedAt" IS NOT NULL
  ),
  ADD CONSTRAINT "doctor_verification_requests_rejection_reason" CHECK (
    "status" <> 'REJECTED' OR "rejectionReason" IS NOT NULL
  ),
  ADD CONSTRAINT "doctor_verification_requests_registration_year" CHECK (
    "registrationYear" IS NULL OR "registrationYear" BETWEEN 1900 AND 2100
  );

-- A token is used at most once and only before it expires.
ALTER TABLE "user_tokens"
  ADD CONSTRAINT "user_tokens_used_before_expiry" CHECK (
    "usedAt" IS NULL OR "usedAt" <= "expiresAt"
  );
