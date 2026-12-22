/**
 * One-off data migration (QA-39): encrypts consultation notes written before
 * notes were encrypted at rest. Idempotent: values already in ciphertext
 * form are skipped, so running it twice (or after a partial run) is safe.
 * Each row is updated with a compare-and-set on the values it read, so a
 * note written concurrently by the application is never overwritten.
 */
import type { PrismaClient } from "@prisma/client";
import { prisma as defaultClient } from "../../config/database.js";
import { isEncryptedValue, sealNote } from "./notes-crypto.js";

export interface NotesMigrationResult {
  scanned: number;
  encrypted: number;
  skipped: number;
  conflicts: number;
}

export const NOTES_MIGRATION_BATCH_SIZE = 500;

const needsSealing = (v: string | null): v is string =>
  v !== null && !isEncryptedValue(v);

export async function encryptConsultationNotes(
  opts: { batchSize?: number; client?: PrismaClient } = {},
): Promise<NotesMigrationResult> {
  const client = opts.client ?? defaultClient;
  const batchSize = opts.batchSize ?? NOTES_MIGRATION_BATCH_SIZE;
  const result: NotesMigrationResult = {
    scanned: 0,
    encrypted: 0,
    skipped: 0,
    conflicts: 0,
  };

  let cursor: string | undefined;
  for (;;) {
    const rows = await client.consultation.findMany({
      where: {
        OR: [{ notes: { not: null } }, { clinicalNotes: { not: null } }],
      },
      select: { id: true, notes: true, clinicalNotes: true },
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.id;

    for (const row of rows) {
      result.scanned++;
      const sealNotes = needsSealing(row.notes);
      const sealClinical = needsSealing(row.clinicalNotes);
      if (!sealNotes && !sealClinical) {
        result.skipped++;
        continue;
      }
      const { count } = await client.consultation.updateMany({
        where: {
          id: row.id,
          notes: row.notes,
          clinicalNotes: row.clinicalNotes,
        },
        data: {
          ...(sealNotes ? { notes: sealNote(row.notes) } : {}),
          ...(sealClinical
            ? { clinicalNotes: sealNote(row.clinicalNotes) }
            : {}),
        },
      });
      if (count === 1) result.encrypted++;
      else result.conflicts++;
    }

    if (rows.length < batchSize) break;
  }

  return result;
}
