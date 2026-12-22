-- Phase 13: reviews and ratings, in-app notifications and their preferences.
-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('BOOKING_CONFIRMED', 'BOOKING_RECEIVED', 'BOOKING_CANCELLED', 'BOOKING_RESCHEDULED', 'PAYMENT_RECEIPT', 'CONSULTATION_REMINDER', 'VERIFICATION_DECISION', 'PASSWORD_CHANGED');

-- AlterTable
ALTER TABLE "doctors" ALTER COLUMN "rating" DROP NOT NULL,
ALTER COLUMN "rating" DROP DEFAULT;

-- CreateTable
CREATE TABLE "reviews" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "patientId" UUID NOT NULL,
    "rating" SMALLINT NOT NULL,
    "comment" VARCHAR(2000),
    "editedAt" TIMESTAMPTZ(6),
    "hiddenAt" TIMESTAMPTZ(6),
    "hiddenReason" VARCHAR(500),
    "hiddenById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "body" VARCHAR(1000) NOT NULL,
    "data" JSONB,
    "dedupeKey" VARCHAR(200) NOT NULL,
    "readAt" TIMESTAMPTZ(6),
    "emailQueuedAt" TIMESTAMPTZ(6),
    "smsQueuedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_preferences" (
    "userId" UUID NOT NULL,
    "bookingEmail" BOOLEAN NOT NULL DEFAULT true,
    "paymentEmail" BOOLEAN NOT NULL DEFAULT true,
    "reminderEmail" BOOLEAN NOT NULL DEFAULT true,
    "reminderSms" BOOLEAN NOT NULL DEFAULT false,
    "timeZone" VARCHAR(64),
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "reviews_consultationId_key" ON "reviews"("consultationId");

-- CreateIndex
CREATE INDEX "reviews_doctorId_createdAt_idx" ON "reviews"("doctorId", "createdAt");

-- CreateIndex
CREATE INDEX "reviews_patientId_createdAt_idx" ON "reviews"("patientId", "createdAt");

-- CreateIndex
CREATE INDEX "reviews_hiddenAt_createdAt_idx" ON "reviews"("hiddenAt", "createdAt");

-- CreateIndex
CREATE INDEX "notifications_userId_createdAt_idx" ON "notifications"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "notifications_createdAt_idx" ON "notifications"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_userId_dedupeKey_key" ON "notifications"("userId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "consultations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_hiddenById_fkey" FOREIGN KEY ("hiddenById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A rating now comes only from reviews, and there are none yet: the 5.00
-- every doctor started with was never earned.
UPDATE "doctors" SET "rating" = NULL, "totalReviews" = 0;

ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rating_check"
  CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_hidden_check"
  CHECK (("hiddenAt" IS NULL) = ("hiddenReason" IS NULL));
ALTER TABLE "doctors" ADD CONSTRAINT "doctors_rating_check"
  CHECK (("rating" IS NULL) = ("totalReviews" = 0)
         AND ("rating" IS NULL OR "rating" BETWEEN 1 AND 5)
         AND "totalReviews" >= 0);

-- A doctor's public reviews, newest first, and the unread badge.
CREATE INDEX "reviews_visible_doctor_idx" ON "reviews"("doctorId", "createdAt" DESC)
  WHERE "hiddenAt" IS NULL;
CREATE INDEX "notifications_unread_idx" ON "notifications"("userId", "createdAt" DESC)
  WHERE "readAt" IS NULL;
