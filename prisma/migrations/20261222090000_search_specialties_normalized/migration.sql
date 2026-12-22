-- Phase 6 (QA-32d): case-insensitive specialty search.
-- "specialtiesNormalized" mirrors "specialties" as lower(btrim(x)). A trigger
-- keeps it in sync on every insert and update, whoever writes the row (the
-- application, the seed, tests or an operator), so it can never drift.

-- AlterTable
ALTER TABLE "doctors" ADD COLUMN     "specialtiesNormalized" TEXT[] DEFAULT ARRAY[]::TEXT[];

CREATE FUNCTION doctors_normalize_specialties() RETURNS trigger AS $$
BEGIN
  NEW."specialtiesNormalized" := COALESCE(
    ARRAY(SELECT lower(btrim(s)) FROM unnest(NEW."specialties") AS s),
    ARRAY[]::TEXT[]
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER doctors_normalize_specialties
BEFORE INSERT OR UPDATE ON "doctors"
FOR EACH ROW EXECUTE FUNCTION doctors_normalize_specialties();

-- Backfill existing rows (the trigger rewrites the column).
UPDATE "doctors" SET "specialties" = "specialties";

-- CreateIndex
CREATE INDEX "doctors_specialtiesNormalized_idx" ON "doctors" USING GIN ("specialtiesNormalized");
