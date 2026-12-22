-- Phase 12: prescription versions, the medicines catalogue, refunds, disputes,
-- invoices and the doctors' ledger.

-- Fuzzy search on medicine names. A trusted extension: the database owner may
-- create it without being a superuser.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateEnum
CREATE TYPE "RefundCause" AS ENUM ('CANCELLATION', 'LATE_PAYMENT', 'ADMIN');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'PROCESSED', 'FAILED');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'WON', 'LOST', 'CLOSED');

-- CreateEnum
CREATE TYPE "LedgerEntryType" AS ENUM ('EARNING', 'REVERSAL');

-- CreateEnum
CREATE TYPE "MedicineSystem" AS ENUM ('AYURVEDIC', 'ALLOPATHIC');

-- DropIndex
DROP INDEX "prescriptions_consultationId_idx";

-- DropIndex
DROP INDEX "prescriptions_consultationId_key";

-- DropIndex
DROP INDEX "prescriptions_patientId_idx";

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "paidAt" TIMESTAMPTZ(6),
ADD COLUMN     "refundedAmount" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "prescriptions" ADD COLUMN     "amendmentReason" TEXT,
ADD COLUMN     "doctorName" VARCHAR(201),
ADD COLUMN     "licenseNumber" VARCHAR(100),
ADD COLUMN     "supersedesId" UUID;

-- Prescriptions issued so far were checked against the doctor's current
-- licence, so that is the one they were signed with.
UPDATE "prescriptions" p
SET "licenseNumber" = d."licenseNumber",
    "doctorName" = COALESCE(NULLIF(btrim(concat_ws(' ', pr."firstName", pr."lastName")), ''), 'Unknown')
FROM "doctors" d
LEFT JOIN "profiles" pr ON pr."userId" = d."userId"
WHERE d."id" = p."doctorId";

ALTER TABLE "prescriptions"
  ALTER COLUMN "doctorName" SET NOT NULL,
  ALTER COLUMN "licenseNumber" SET NOT NULL;

-- CreateTable
CREATE TABLE "medicines" (
    "id" UUID NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "genericName" VARCHAR(200),
    "system" "MedicineSystem" NOT NULL,
    "form" VARCHAR(50) NOT NULL,
    "strength" VARCHAR(100),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "searchText" VARCHAR(520) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "medicines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "cause" "RefundCause" NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "providerRefundId" VARCHAR(100),
    "failureReason" VARCHAR(500),
    "requestedById" UUID,
    "idempotencyKey" VARCHAR(300),
    "settledAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "disputes" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "providerDisputeId" VARCHAR(100),
    "amount" DECIMAL(10,2) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "respondBy" TIMESTAMPTZ(6),
    "note" VARCHAR(1000),
    "resolvedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_counters" (
    "financialYear" VARCHAR(7) NOT NULL,
    "lastNumber" INTEGER NOT NULL,

    CONSTRAINT "invoice_counters_pkey" PRIMARY KEY ("financialYear")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "financialYear" VARCHAR(7) NOT NULL,
    "sequence" INTEGER NOT NULL,
    "paymentId" UUID NOT NULL,
    "patientName" VARCHAR(201) NOT NULL,
    "doctorName" VARCHAR(201) NOT NULL,
    "totalAmount" DECIMAL(10,2) NOT NULL,
    "taxableAmount" DECIMAL(10,2) NOT NULL,
    "gstRate" DECIMAL(5,2) NOT NULL,
    "gstAmount" DECIMAL(10,2) NOT NULL,
    "issuedAt" TIMESTAMPTZ(6) NOT NULL,
    "objectKey" VARCHAR(255),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "doctor_ledger_entries" (
    "id" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "type" "LedgerEntryType" NOT NULL,
    "grossAmount" DECIMAL(10,2) NOT NULL,
    "feePercent" DECIMAL(5,2) NOT NULL,
    "platformFee" DECIMAL(10,2) NOT NULL,
    "netAmount" DECIMAL(10,2) NOT NULL,
    "refundId" UUID,
    "disputeId" UUID,
    "payoutId" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "doctor_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payouts" (
    "id" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "entryCount" INTEGER NOT NULL,
    "reference" VARCHAR(100) NOT NULL,
    "recordedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payouts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "medicines_name_key" ON "medicines"("name");

-- CreateIndex
CREATE INDEX "medicines_searchText_idx" ON "medicines" USING GIN ("searchText" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "refunds_providerRefundId_key" ON "refunds"("providerRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_idempotencyKey_key" ON "refunds"("idempotencyKey");

-- CreateIndex
CREATE INDEX "refunds_paymentId_createdAt_idx" ON "refunds"("paymentId", "createdAt");

-- CreateIndex
CREATE INDEX "refunds_status_createdAt_idx" ON "refunds"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "disputes_providerDisputeId_key" ON "disputes"("providerDisputeId");

-- CreateIndex
CREATE INDEX "disputes_paymentId_idx" ON "disputes"("paymentId");

-- CreateIndex
CREATE INDEX "disputes_status_createdAt_idx" ON "disputes"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_number_key" ON "invoices"("number");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_paymentId_key" ON "invoices"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_objectKey_key" ON "invoices"("objectKey");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_financialYear_sequence_key" ON "invoices"("financialYear", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "doctor_ledger_entries_refundId_key" ON "doctor_ledger_entries"("refundId");

-- CreateIndex
CREATE UNIQUE INDEX "doctor_ledger_entries_disputeId_key" ON "doctor_ledger_entries"("disputeId");

-- CreateIndex
CREATE INDEX "doctor_ledger_entries_doctorId_createdAt_idx" ON "doctor_ledger_entries"("doctorId", "createdAt");

-- CreateIndex
CREATE INDEX "doctor_ledger_entries_paymentId_idx" ON "doctor_ledger_entries"("paymentId");

-- CreateIndex
CREATE INDEX "doctor_ledger_entries_consultationId_idx" ON "doctor_ledger_entries"("consultationId");

-- CreateIndex
CREATE INDEX "doctor_ledger_entries_payoutId_idx" ON "doctor_ledger_entries"("payoutId");

-- CreateIndex
CREATE UNIQUE INDEX "payouts_reference_key" ON "payouts"("reference");

-- CreateIndex
CREATE INDEX "payouts_doctorId_createdAt_idx" ON "payouts"("doctorId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "payments_providerReference_key" ON "payments"("providerReference");

-- CreateIndex
CREATE UNIQUE INDEX "prescriptions_supersedesId_key" ON "prescriptions"("supersedesId");

-- CreateIndex
CREATE INDEX "prescriptions_patientId_createdAt_idx" ON "prescriptions"("patientId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "prescriptions_consultationId_version_key" ON "prescriptions"("consultationId", "version");

-- AddForeignKey
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "prescriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_ledger_entries" ADD CONSTRAINT "doctor_ledger_entries_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_ledger_entries" ADD CONSTRAINT "doctor_ledger_entries_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "consultations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_ledger_entries" ADD CONSTRAINT "doctor_ledger_entries_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_ledger_entries" ADD CONSTRAINT "doctor_ledger_entries_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "refunds"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_ledger_entries" ADD CONSTRAINT "doctor_ledger_entries_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "disputes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "doctor_ledger_entries" ADD CONSTRAINT "doctor_ledger_entries_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "payouts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_recordedById_fkey" FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The application keeps these rules; the database makes sure of it.
ALTER TABLE "payments" ADD CONSTRAINT "payments_refunded_check"
  CHECK ("refundedAmount" >= 0 AND "refundedAmount" <= "amount");
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_amount_check" CHECK ("amount" > 0);
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_amount_check" CHECK ("amount" > 0);
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_amount_check" CHECK ("amount" > 0);
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_total_check"
  CHECK ("taxableAmount" + "gstAmount" = "totalAmount");
ALTER TABLE "doctor_ledger_entries" ADD CONSTRAINT "doctor_ledger_entries_net_check"
  CHECK ("grossAmount" - "platformFee" = "netAmount");
-- A consultation earns once.
CREATE UNIQUE INDEX "doctor_ledger_entries_one_earning_key"
  ON "doctor_ledger_entries" ("consultationId") WHERE "type" = 'EARNING';

-- Data: payments settled before these columns existed.
UPDATE "payments" SET "paidAt" = "updatedAt"
WHERE "status" IN ('SUCCESS', 'REFUND_PENDING', 'REFUNDED');
UPDATE "payments" SET "refundedAmount" = "amount" WHERE "status" = 'REFUNDED';
-- Refunds that were owed but never sent: the worker sends them now.
INSERT INTO "refunds" ("id", "paymentId", "amount", "cause", "reason", "updatedAt")
SELECT gen_random_uuid(), "id", "amount", 'CANCELLATION', 'Booking cancelled', CURRENT_TIMESTAMP
FROM "payments" WHERE "status" = 'REFUND_PENDING';

-- Data: the medicines catalogue.
INSERT INTO "medicines" ("id", "name", "genericName", "system", "form", "strength", "searchText", "updatedAt")
SELECT gen_random_uuid(), v.name, v.generic, v.system::"MedicineSystem", v.form, v.strength,
       lower(concat_ws(' ', v.name, v.generic, v.strength)), CURRENT_TIMESTAMP
FROM (VALUES
  ('AYURVEDIC', 'Triphala Churna', 'Haritaki, Bibhitaki, Amalaki', 'Churna', NULL),
  ('AYURVEDIC', 'Triphala Guggulu', 'Triphala, Guggulu, Pippali', 'Tablet', '500 mg'),
  ('AYURVEDIC', 'Ashwagandha Churna', 'Withania somnifera', 'Churna', NULL),
  ('AYURVEDIC', 'Ashwagandha Capsules', 'Withania somnifera extract', 'Capsule', '500 mg'),
  ('AYURVEDIC', 'Ashwagandharishta', 'Withania somnifera', 'Arishta', NULL),
  ('AYURVEDIC', 'Brahmi Vati', 'Bacopa monnieri', 'Tablet', '250 mg'),
  ('AYURVEDIC', 'Brahmi Ghrita', 'Bacopa monnieri', 'Ghrita', NULL),
  ('AYURVEDIC', 'Saraswatarishta', 'Bacopa monnieri compound', 'Arishta', NULL),
  ('AYURVEDIC', 'Chyawanprash', 'Amalaki compound', 'Avaleha', NULL),
  ('AYURVEDIC', 'Shatavari Churna', 'Asparagus racemosus', 'Churna', NULL),
  ('AYURVEDIC', 'Shatavari Kalpa', 'Asparagus racemosus', 'Granules', NULL),
  ('AYURVEDIC', 'Arjunarishta', 'Terminalia arjuna', 'Arishta', NULL),
  ('AYURVEDIC', 'Dashamoolarishta', 'Dashamoola compound', 'Arishta', NULL),
  ('AYURVEDIC', 'Dashamoola Kwath', 'Dashamoola', 'Kwath', NULL),
  ('AYURVEDIC', 'Avipattikar Churna', 'Trivrit, Lavanga compound', 'Churna', NULL),
  ('AYURVEDIC', 'Hingwashtak Churna', 'Hingu compound', 'Churna', NULL),
  ('AYURVEDIC', 'Trikatu Churna', 'Shunthi, Maricha, Pippali', 'Churna', NULL),
  ('AYURVEDIC', 'Sitopaladi Churna', 'Vamshalochana, Pippali compound', 'Churna', NULL),
  ('AYURVEDIC', 'Talisadi Churna', 'Talisapatra compound', 'Churna', NULL),
  ('AYURVEDIC', 'Kutajghan Vati', 'Holarrhena antidysenterica', 'Tablet', NULL),
  ('AYURVEDIC', 'Chitrakadi Vati', 'Chitraka compound', 'Tablet', NULL),
  ('AYURVEDIC', 'Arogyavardhini Vati', 'Kutki compound', 'Tablet', '250 mg'),
  ('AYURVEDIC', 'Chandraprabha Vati', 'Shilajit, Guggulu compound', 'Tablet', '250 mg'),
  ('AYURVEDIC', 'Kaishore Guggulu', 'Guduchi, Triphala, Guggulu', 'Tablet', '500 mg'),
  ('AYURVEDIC', 'Yograj Guggulu', 'Guggulu compound', 'Tablet', '500 mg'),
  ('AYURVEDIC', 'Kanchanar Guggulu', 'Kanchanara, Guggulu', 'Tablet', '500 mg'),
  ('AYURVEDIC', 'Medohar Guggulu', 'Guggulu compound', 'Tablet', '500 mg'),
  ('AYURVEDIC', 'Mahasudarshan Churna', 'Kiratatikta compound', 'Churna', NULL),
  ('AYURVEDIC', 'Giloy Ghan Vati', 'Tinospora cordifolia (Guduchi)', 'Tablet', '500 mg'),
  ('AYURVEDIC', 'Tulsi Drops', 'Ocimum sanctum', 'Drops', NULL),
  ('AYURVEDIC', 'Neem Capsules', 'Azadirachta indica (Nimba)', 'Capsule', '500 mg'),
  ('AYURVEDIC', 'Khadirarishta', 'Acacia catechu compound', 'Arishta', NULL),
  ('AYURVEDIC', 'Kumaryasava', 'Aloe vera compound', 'Asava', NULL),
  ('AYURVEDIC', 'Punarnavadi Kashaya', 'Boerhavia diffusa compound', 'Kwath', NULL),
  ('AYURVEDIC', 'Gokshuradi Guggulu', 'Tribulus terrestris, Guggulu', 'Tablet', '500 mg'),
  ('AYURVEDIC', 'Shilajit Capsules', 'Purified Shilajit', 'Capsule', '500 mg'),
  ('AYURVEDIC', 'Mahanarayan Taila', 'Shatavari, Ashwagandha oil', 'Oil', NULL),
  ('AYURVEDIC', 'Ksheerabala Taila', 'Sida cordifolia oil', 'Oil', NULL),
  ('AYURVEDIC', 'Bhringraj Taila', 'Eclipta alba oil', 'Oil', NULL),
  ('AYURVEDIC', 'Kumkumadi Taila', 'Saffron compound oil', 'Oil', NULL),
  ('AYURVEDIC', 'Anu Taila', 'Nasya oil', 'Nasal drops', NULL),
  ('AYURVEDIC', 'Isabgol Husk', 'Plantago ovata', 'Powder', NULL),
  ('ALLOPATHIC', 'Paracetamol 500 mg', 'Paracetamol (acetaminophen)', 'Tablet', '500 mg'),
  ('ALLOPATHIC', 'Paracetamol 650 mg', 'Paracetamol (acetaminophen)', 'Tablet', '650 mg'),
  ('ALLOPATHIC', 'Ibuprofen 400 mg', 'Ibuprofen', 'Tablet', '400 mg'),
  ('ALLOPATHIC', 'Aspirin 75 mg', 'Acetylsalicylic acid', 'Tablet', '75 mg'),
  ('ALLOPATHIC', 'Cetirizine 10 mg', 'Cetirizine', 'Tablet', '10 mg'),
  ('ALLOPATHIC', 'Levocetirizine 5 mg', 'Levocetirizine', 'Tablet', '5 mg'),
  ('ALLOPATHIC', 'Fexofenadine 120 mg', 'Fexofenadine', 'Tablet', '120 mg'),
  ('ALLOPATHIC', 'Montelukast 10 mg', 'Montelukast', 'Tablet', '10 mg'),
  ('ALLOPATHIC', 'Pantoprazole 40 mg', 'Pantoprazole', 'Tablet', '40 mg'),
  ('ALLOPATHIC', 'Omeprazole 20 mg', 'Omeprazole', 'Capsule', '20 mg'),
  ('ALLOPATHIC', 'Famotidine 20 mg', 'Famotidine', 'Tablet', '20 mg'),
  ('ALLOPATHIC', 'Domperidone 10 mg', 'Domperidone', 'Tablet', '10 mg'),
  ('ALLOPATHIC', 'Ondansetron 4 mg', 'Ondansetron', 'Tablet', '4 mg'),
  ('ALLOPATHIC', 'Loperamide 2 mg', 'Loperamide', 'Capsule', '2 mg'),
  ('ALLOPATHIC', 'Oral Rehydration Salts', 'Sodium chloride, Glucose, Potassium chloride, Citrate', 'Powder', NULL),
  ('ALLOPATHIC', 'Lactulose Syrup', 'Lactulose', 'Syrup', '10 g/15 ml'),
  ('ALLOPATHIC', 'Amoxicillin 500 mg', 'Amoxicillin', 'Capsule', '500 mg'),
  ('ALLOPATHIC', 'Azithromycin 500 mg', 'Azithromycin', 'Tablet', '500 mg'),
  ('ALLOPATHIC', 'Doxycycline 100 mg', 'Doxycycline', 'Capsule', '100 mg'),
  ('ALLOPATHIC', 'Metformin 500 mg', 'Metformin', 'Tablet', '500 mg'),
  ('ALLOPATHIC', 'Glimepiride 1 mg', 'Glimepiride', 'Tablet', '1 mg'),
  ('ALLOPATHIC', 'Amlodipine 5 mg', 'Amlodipine', 'Tablet', '5 mg'),
  ('ALLOPATHIC', 'Telmisartan 40 mg', 'Telmisartan', 'Tablet', '40 mg'),
  ('ALLOPATHIC', 'Losartan 50 mg', 'Losartan', 'Tablet', '50 mg'),
  ('ALLOPATHIC', 'Atorvastatin 10 mg', 'Atorvastatin', 'Tablet', '10 mg'),
  ('ALLOPATHIC', 'Rosuvastatin 10 mg', 'Rosuvastatin', 'Tablet', '10 mg'),
  ('ALLOPATHIC', 'Levothyroxine 50 mcg', 'Levothyroxine', 'Tablet', '50 mcg'),
  ('ALLOPATHIC', 'Salbutamol Inhaler', 'Salbutamol (albuterol)', 'Inhaler', '100 mcg'),
  ('ALLOPATHIC', 'Clotrimazole Cream', 'Clotrimazole', 'Cream', '1%'),
  ('ALLOPATHIC', 'Hydrocortisone Cream', 'Hydrocortisone', 'Cream', '1%'),
  ('ALLOPATHIC', 'Cholecalciferol 60000 IU', 'Vitamin D3', 'Capsule', '60000 IU'),
  ('ALLOPATHIC', 'Methylcobalamin 1500 mcg', 'Vitamin B12', 'Tablet', '1500 mcg'),
  ('ALLOPATHIC', 'Folic Acid 5 mg', 'Vitamin B9', 'Tablet', '5 mg'),
  ('ALLOPATHIC', 'Ferrous Ascorbate and Folic Acid', 'Iron, Folic acid', 'Tablet', '100 mg + 1.5 mg'),
  ('ALLOPATHIC', 'Calcium Carbonate and Vitamin D3', 'Calcium, Vitamin D3', 'Tablet', '500 mg')
) AS v(system, name, generic, form, strength);
