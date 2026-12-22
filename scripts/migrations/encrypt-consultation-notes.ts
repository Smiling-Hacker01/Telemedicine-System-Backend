/**
 * Encrypts consultation notes stored as plaintext (QA-39). Safe to run more
 * than once; already-encrypted values are left alone.
 *
 *   npx tsx scripts/migrations/encrypt-consultation-notes.ts [--batch-size=500]
 *
 * Needs the application environment (DATABASE_URL, DATA_ENCRYPTION_KEY, ...).
 */
import { prisma } from "../../src/config/database.js";
import {
  encryptConsultationNotes,
  NOTES_MIGRATION_BATCH_SIZE,
} from "../../src/modules/consultations/notes-migration.js";

function batchSizeArg(): number {
  const arg = process.argv.find((a) => a.startsWith("--batch-size="));
  if (!arg) return NOTES_MIGRATION_BATCH_SIZE;
  const n = Number(arg.split("=")[1]);
  if (!Number.isInteger(n) || n < 1 || n > 10_000) {
    throw new Error("--batch-size must be an integer from 1 to 10000");
  }
  return n;
}

async function main() {
  const result = await encryptConsultationNotes({ batchSize: batchSizeArg() });
  console.log(
    JSON.stringify({ migration: "encrypt-consultation-notes", ...result }),
  );
  if (result.conflicts > 0) {
    console.error(
      `${result.conflicts} row(s) changed while being migrated; run the script again.`,
    );
    process.exitCode = 2;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
