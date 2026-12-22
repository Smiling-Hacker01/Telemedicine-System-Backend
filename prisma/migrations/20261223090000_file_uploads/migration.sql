-- CreateEnum
CREATE TYPE "FileStatus" AS ENUM ('PENDING', 'READY', 'REJECTED', 'EXPIRED');

-- CreateTable
CREATE TABLE "file_uploads" (
    "id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "purpose" VARCHAR(64) NOT NULL,
    "objectKey" VARCHAR(255) NOT NULL,
    "filename" VARCHAR(255) NOT NULL,
    "contentType" VARCHAR(100) NOT NULL,
    "maxBytes" INTEGER NOT NULL,
    "sizeBytes" INTEGER,
    "status" "FileStatus" NOT NULL DEFAULT 'PENDING',
    "rejectionReason" VARCHAR(255),
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "completedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "file_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "file_uploads_objectKey_key" ON "file_uploads"("objectKey");

-- CreateIndex
CREATE INDEX "file_uploads_ownerId_createdAt_idx" ON "file_uploads"("ownerId", "createdAt");

-- CreateIndex
CREATE INDEX "file_uploads_status_expiresAt_idx" ON "file_uploads"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "file_uploads" ADD CONSTRAINT "file_uploads_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

