-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'REFUND_PENDING';

-- DropIndex
DROP INDEX "consultations_slotId_key";

-- DropIndex
DROP INDEX "idempotency_records_key_idx";

-- DropIndex
DROP INDEX "idempotency_records_key_key";

-- AlterTable
ALTER TABLE "consultations" ADD COLUMN     "activeSlotId" UUID,
ADD COLUMN     "paymentDueAt" TIMESTAMPTZ(6);

-- Data: idempotency records are short-lived (24 h) replay caches with no owner
-- to backfill; the new rows are scoped per user, so the old ones are dropped.
DELETE FROM "idempotency_records";

-- AlterTable
ALTER TABLE "idempotency_records" ADD COLUMN     "status" "IdempotencyStatus" NOT NULL DEFAULT 'IN_PROGRESS',
ADD COLUMN     "userId" UUID NOT NULL,
ALTER COLUMN "statusCode" DROP NOT NULL,
ALTER COLUMN "responseBody" DROP NOT NULL;

-- Data: every booking that is not cancelled holds its slot. Before this
-- migration slotId was unique, so there is at most one such row per slot.
-- Idempotent: rows already backfilled are skipped.
UPDATE "consultations"
SET "activeSlotId" = "slotId"
WHERE "status" <> 'CANCELLED' AND "activeSlotId" IS NULL;

-- Data: unpaid bookings get the default 15-minute payment hold from creation.
UPDATE "consultations"
SET "paymentDueAt" = "createdAt" + interval '15 minutes'
WHERE "status" = 'PENDING_PAYMENT' AND "paymentDueAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "consultations_activeSlotId_key" ON "consultations"("activeSlotId");

-- CreateIndex
CREATE INDEX "consultations_slotId_idx" ON "consultations"("slotId");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_records_userId_key_key" ON "idempotency_records"("userId", "key");

-- AddForeignKey
ALTER TABLE "idempotency_records" ADD CONSTRAINT "idempotency_records_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

