-- CreateTable
CREATE TABLE "consultation_messages" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "senderId" UUID NOT NULL,
    "clientMessageId" VARCHAR(64) NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consultation_attachments" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "uploadedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consultation_intakes" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "payload" TEXT NOT NULL,
    "submittedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "consultation_intakes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consultation_call_events" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "eventId" VARCHAR(100) NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "roomSid" VARCHAR(64) NOT NULL,
    "participantId" UUID,
    "participantSid" VARCHAR(64),
    "occurredAt" TIMESTAMPTZ(6) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_call_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "consultation_messages_consultationId_seq_key" ON "consultation_messages"("consultationId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "consultation_messages_consultationId_senderId_clientMessage_key" ON "consultation_messages"("consultationId", "senderId", "clientMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "consultation_attachments_fileId_key" ON "consultation_attachments"("fileId");

-- CreateIndex
CREATE INDEX "consultation_attachments_consultationId_createdAt_idx" ON "consultation_attachments"("consultationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "consultation_intakes_consultationId_key" ON "consultation_intakes"("consultationId");

-- CreateIndex
CREATE UNIQUE INDEX "consultation_call_events_eventId_key" ON "consultation_call_events"("eventId");

-- CreateIndex
CREATE INDEX "consultation_call_events_consultationId_roomSid_idx" ON "consultation_call_events"("consultationId", "roomSid");

-- CreateIndex
CREATE INDEX "consultations_doctorId_patientId_scheduledStartTime_idx" ON "consultations"("doctorId", "patientId", "scheduledStartTime");

-- AddForeignKey
ALTER TABLE "consultation_messages" ADD CONSTRAINT "consultation_messages_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "consultations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consultation_messages" ADD CONSTRAINT "consultation_messages_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consultation_attachments" ADD CONSTRAINT "consultation_attachments_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "consultations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consultation_attachments" ADD CONSTRAINT "consultation_attachments_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "file_uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consultation_attachments" ADD CONSTRAINT "consultation_attachments_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consultation_intakes" ADD CONSTRAINT "consultation_intakes_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "consultations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consultation_call_events" ADD CONSTRAINT "consultation_call_events_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "consultations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

