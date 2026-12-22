-- CreateEnum
CREATE TYPE "Weekday" AS ENUM ('MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY');

-- AlterTable
ALTER TABLE "availability_slots" ADD COLUMN     "cancelledAt" TIMESTAMPTZ(6),
ADD COLUMN     "closeOnRelease" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "templateId" UUID;

-- AlterTable
ALTER TABLE "consultations" ADD COLUMN     "rescheduleCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "schedule_templates" (
    "id" UUID NOT NULL,
    "doctorId" UUID NOT NULL,
    "weekday" "Weekday" NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "slotDurationMinutes" INTEGER NOT NULL,
    "bufferMinutes" INTEGER NOT NULL,
    "timezone" VARCHAR(64) NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "schedule_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "specialties" (
    "id" UUID NOT NULL,
    "slug" VARCHAR(100) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "description" VARCHAR(500),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "specialties_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "schedule_templates_doctorId_weekday_idx" ON "schedule_templates"("doctorId", "weekday");

-- CreateIndex
CREATE UNIQUE INDEX "specialties_slug_key" ON "specialties"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "specialties_name_key" ON "specialties"("name");

-- CreateIndex
CREATE INDEX "availability_slots_templateId_startTime_idx" ON "availability_slots"("templateId", "startTime");

-- AddForeignKey
ALTER TABLE "availability_slots" ADD CONSTRAINT "availability_slots_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "schedule_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "schedule_templates" ADD CONSTRAINT "schedule_templates_doctorId_fkey" FOREIGN KEY ("doctorId") REFERENCES "doctors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The application validates these too; the checks keep raw SQL honest.
ALTER TABLE "schedule_templates"
  ADD CONSTRAINT "schedule_templates_window_check"
    CHECK ("startMinute" >= 0 AND "endMinute" <= 1440 AND "startMinute" + "slotDurationMinutes" <= "endMinute"),
  ADD CONSTRAINT "schedule_templates_slot_check"
    CHECK ("slotDurationMinutes" > 0 AND "bufferMinutes" >= 0),
  ADD CONSTRAINT "schedule_templates_effective_check"
    CHECK ("effectiveTo" IS NULL OR "effectiveTo" >= "effectiveFrom");

-- Data: until now only a doctor could cancel a slot, so every cancelled slot
-- was cancelled by hand.
UPDATE "availability_slots" SET "cancelledAt" = "updatedAt" WHERE "status" = 'CANCELLED';

-- Data: the specialties catalogue.
INSERT INTO "specialties" ("id", "slug", "name", "description", "updatedAt")
SELECT gen_random_uuid(), v.slug, v.name, v.description, CURRENT_TIMESTAMP
FROM (VALUES
  ('ayurveda', 'Ayurveda', 'Classical Ayurvedic consultation and constitution (prakriti) assessment'),
  ('cardiac-wellness', 'Cardiac Wellness', 'Blood pressure, cholesterol and heart-healthy living'),
  ('dermatology', 'Dermatology', 'Skin conditions such as acne, eczema and psoriasis'),
  ('diabetes-metabolic-health', 'Diabetes & Metabolic Health', 'Blood sugar, thyroid and weight management'),
  ('digestive-health', 'Digestive Health', 'Acidity, IBS, constipation and gut health'),
  ('general-medicine', 'General Medicine', 'First consultation for common illnesses'),
  ('geriatric-wellness', 'Geriatric Wellness', 'Care for older adults'),
  ('hair-scalp-care', 'Hair & Scalp Care', 'Hair fall, dandruff and scalp conditions'),
  ('joint-spine-care', 'Joint & Spine Care', 'Arthritis, back pain and mobility'),
  ('mental-wellness', 'Mental Wellness', 'Anxiety, sleep and emotional health'),
  ('nutrition-lifestyle', 'Nutrition & Lifestyle', 'Diet planning and daily routine'),
  ('paediatrics', 'Paediatrics', 'Care for infants, children and adolescents'),
  ('panchakarma', 'Panchakarma', 'Detoxification and rejuvenation therapies'),
  ('respiratory-health', 'Respiratory Health', 'Asthma, allergies and recurrent colds'),
  ('stress-management', 'Stress Management', 'Relaxation, meditation and stress relief'),
  ('womens-health', 'Women''s Health', 'Menstrual, hormonal and pregnancy care')
) AS v(slug, name, description);
