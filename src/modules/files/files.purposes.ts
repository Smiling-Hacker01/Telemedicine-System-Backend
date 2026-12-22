/**
 * What each kind of upload may contain, how large it may be and who may
 * upload it. A purpose is fixed when the upload starts; the later phases
 * that consume files (doctor verification, consultation attachments) add
 * their own ownership rules on top.
 */
import { UserRole } from "@prisma/client";
import type { SniffedType } from "./magic-bytes.js";

export interface FilePurpose {
  contentTypes: readonly SniffedType[];
  maxBytes: number;
  roles: readonly UserRole[];
}

const MB = 1024 * 1024;

export const FILE_PURPOSES = {
  /** Licence, degree and ID documents for the verified badge (Phase 9). */
  "doctor-verification": {
    contentTypes: ["application/pdf", "image/png", "image/jpeg"],
    maxBytes: 10 * MB,
    roles: [UserRole.DOCTOR],
  },
  /** Lab reports and images shared in a consultation (Phase 11). */
  "consultation-attachment": {
    contentTypes: ["application/pdf", "image/png", "image/jpeg", "image/webp"],
    maxBytes: 20 * MB,
    roles: [UserRole.PATIENT, UserRole.DOCTOR],
  },
} as const satisfies Record<string, FilePurpose>;

export type FilePurposeName = keyof typeof FILE_PURPOSES;
export const FILE_PURPOSE_NAMES = Object.keys(FILE_PURPOSES) as [
  FilePurposeName,
  ...FilePurposeName[],
];

/** Every content type any purpose accepts. */
export const UPLOADABLE_CONTENT_TYPES = [
  ...new Set(
    Object.values(FILE_PURPOSES).flatMap(
      (p) => p.contentTypes as readonly SniffedType[],
    ),
  ),
] as [SniffedType, ...SniffedType[]];

/** Most pending (unfinished) uploads one user may have at a time. */
export const MAX_PENDING_UPLOADS_PER_USER = 20;
