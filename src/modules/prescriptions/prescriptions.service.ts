/**
 * Prescriptions: issued once per consultation, never changed. A correction is
 * a new version that replaces the last one (Phase 12, decision D12); readers
 * get the version in force and the history.
 */
import { doctorDisplayName } from "../../shared/utils/names.js";
import crypto from "crypto";
import {
  AuditOutcome,
  ConsultationStatus,
  Prisma,
  UserRole,
  type Prescription,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { encryptData, decryptData } from "../../shared/security/crypto.js";
import { auditService } from "../../shared/security/audit.service.js";
import { prescriptionsIssuedCounter } from "../../infrastructure/observability/metrics.js";
import { renderPdf } from "../../infrastructure/pdf/pdf-renderer.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import { isUniqueViolation } from "../../shared/db/transaction-retry.js";
import {
  AmendmentWindowClosedError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
  PrescriptionIntegrityError,
  PrescriptionSupersededError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import {
  medicationItemSchema,
  type AmendPrescriptionInput,
  type CreatePrescriptionInput,
  type PrescriptionContent,
} from "./prescriptions.schemas.js";
import {
  signatureDigest,
  signPrescription,
  verifyPrescriptionSignature,
} from "./prescription-signature.js";
import { prescriptionDocument } from "./prescription-pdf.js";
import type {
  PrescriptionDto,
  PrescriptionEntryDto,
  PrescriptionVerificationDto,
} from "./prescriptions.dto.js";

type RequestingUser = { userId: string; role: UserRole };

/** How long after the first version its doctor may amend it (D12). */
export const AMENDMENT_WINDOW_DAYS = 7;
export const AMENDMENT_WINDOW_MS = AMENDMENT_WINDOW_DAYS * 24 * 3600 * 1000;

const IMMUTABLE_MESSAGE =
  "A prescription has already been issued for this consultation and is immutable. Its doctor can amend it.";

const signingDoctor = {
  select: {
    userId: true,
    licenseNumber: true,
    user: {
      select: { profile: { select: { firstName: true, lastName: true } } },
    },
  },
} satisfies Prisma.DoctorDefaultArgs;

type SigningDoctor = Prisma.DoctorGetPayload<typeof signingDoctor>;

function doctorNameOf(d: SigningDoctor): string {
  return doctorDisplayName(d.user.profile) ?? "Doctor";
}

export class PrescriptionsService {
  /** The row for a version: plaintext signed first (QA-37), PHI encrypted. */
  private seal(
    consultation: { id: string; doctorId: string; patientId: string },
    doctor: SigningDoctor,
    content: PrescriptionContent,
    version: number,
  ) {
    const { licenseNumber } = doctor;
    const advice = content.advice ?? null;
    const { signature, signatureVersion } = signPrescription({
      doctorId: consultation.doctorId,
      licenseNumber,
      consultationId: consultation.id,
      patientId: consultation.patientId,
      diagnosis: content.diagnosis,
      medications: content.medications,
      advice,
      version,
    });
    return {
      consultationId: consultation.id,
      doctorId: consultation.doctorId,
      patientId: consultation.patientId,
      diagnosis: encryptData(content.diagnosis),
      medications: encryptData(JSON.stringify(content.medications)),
      advice: advice === null ? null : encryptData(advice),
      digitalSignature: signature,
      signatureVersion,
      version,
      doctorName: doctorNameOf(doctor),
      licenseNumber,
      isImmutable: true,
    };
  }

  async createPrescription(
    userId: string,
    input: CreatePrescriptionInput,
    meta: RequestMeta = {},
  ): Promise<PrescriptionDto> {
    // 1. Fetch consultation
    const consultation = await prisma.consultation.findUnique({
      where: { id: input.consultationId },
      include: {
        doctor: signingDoctor,
        prescriptions: { select: { id: true }, take: 1 },
      },
    });

    if (!consultation) {
      throw new NotFoundError("Consultation", input.consultationId);
    }

    // 2. Strict authorization: Only the assigned doctor can issue a prescription
    if (consultation.doctor.userId !== userId) {
      throw new ForbiddenError(
        "You can only issue prescriptions for consultations assigned to you",
      );
    }

    // 3. Status validation: Consultation must be IN_PROGRESS or COMPLETED
    if (
      consultation.status !== ConsultationStatus.IN_PROGRESS &&
      consultation.status !== ConsultationStatus.COMPLETED
    ) {
      throw new ValidationError(
        `Prescription cannot be issued while consultation is in '${consultation.status}' status. It must be IN_PROGRESS or COMPLETED.`,
      );
    }

    // 4. Immutability check: a second one is an amendment, not a new issue
    if (consultation.prescriptions.length > 0) {
      throw new ConflictError(IMMUTABLE_MESSAGE);
    }

    // 5. Persist. The unique (consultationId, version) settles a race between
    // two concurrent issues: the loser gets the same 409 as a late retry.
    let row;
    try {
      row = await prisma.prescription.create({
        data: this.seal(consultation, consultation.doctor, input, 1),
      });
    } catch (err) {
      if (isUniqueViolation(err, "consultationId")) {
        throw new ConflictError(IMMUTABLE_MESSAGE);
      }
      throw err;
    }
    await this.auditIssue("PRESCRIPTION_ISSUED", userId, row, meta);
    // The issuing doctor gets the plaintext back.
    return this.toDto(row, input, true);
  }

  /**
   * Issues the next version. Only the doctor who issued it, only from the
   * latest version (so nobody overwrites a correction they have not seen),
   * and within 7 days of the first version.
   */
  async amend(
    userId: string,
    prescriptionId: string,
    input: AmendPrescriptionInput,
    meta: RequestMeta = {},
    now = new Date(),
  ): Promise<PrescriptionDto> {
    const current = await prisma.prescription.findUnique({
      where: { id: prescriptionId },
      include: {
        doctor: signingDoctor,
        supersededBy: { select: { id: true } },
      },
    });
    if (!current) throw new NotFoundError("Prescription", prescriptionId);
    if (current.doctor.userId !== userId) {
      await this.auditRead(
        "PRESCRIPTION_AMENDED",
        current,
        { userId, role: UserRole.DOCTOR },
        meta,
        AuditOutcome.FAILURE,
      );
      throw new ForbiddenError(
        "Only the doctor who issued this prescription can amend it",
      );
    }
    const first = await prisma.prescription.findUniqueOrThrow({
      where: {
        consultationId_version: {
          consultationId: current.consultationId,
          version: 1,
        },
      },
      select: { createdAt: true },
    });
    if (now.getTime() - first.createdAt.getTime() > AMENDMENT_WINDOW_MS) {
      throw new AmendmentWindowClosedError(
        `A prescription can be amended for ${AMENDMENT_WINDOW_DAYS} days after it was issued`,
      );
    }
    if (current.supersededBy) throw new PrescriptionSupersededError();

    let row;
    try {
      row = await prisma.prescription.create({
        data: {
          ...this.seal(
            {
              id: current.consultationId,
              doctorId: current.doctorId,
              patientId: current.patientId,
            },
            current.doctor,
            input,
            current.version + 1,
          ),
          supersedesId: current.id,
          amendmentReason: encryptData(input.reason),
        },
      });
    } catch (err) {
      // A parallel amendment of the same version was faster.
      if (isUniqueViolation(err)) throw new PrescriptionSupersededError();
      throw err;
    }
    await this.auditIssue("PRESCRIPTION_AMENDED", userId, row, meta);
    return this.toDto(row, { ...input, amendmentReason: input.reason }, true);
  }

  /** The version in force and the ones it replaced, newest first. */
  async getPrescriptionByConsultationId(
    consultationId: string,
    requestingUser: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<{
    prescription: PrescriptionDto;
    history: PrescriptionEntryDto[];
  }> {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      select: {
        patientId: true,
        doctor: { select: { userId: true } },
        prescriptions: { orderBy: { version: "desc" } },
      },
    });
    const latest = consultation?.prescriptions[0];
    if (!latest) {
      throw new NotFoundError("Prescription for consultation", consultationId);
    }
    await this.requireReader(
      latest,
      consultation.doctor.userId,
      requestingUser,
      meta,
    );
    const prescription = await this.open(latest, requestingUser, meta);
    const history: PrescriptionEntryDto[] = [];
    for (const old of consultation.prescriptions.slice(1)) {
      history.push(await this.entry(old, requestingUser, meta));
    }
    return { prescription, history };
  }

  /** The patient's prescriptions, each in its latest version, newest first. */
  async listForPatient(
    user: RequestingUser,
    { page, limit }: { page: number; limit: number },
    meta: RequestMeta = {},
  ): Promise<{ items: PrescriptionEntryDto[]; total: number }> {
    const where: Prisma.PrescriptionWhereInput = {
      patientId: user.userId,
      supersededBy: { is: null },
    };
    const [rows, total] = await prisma.$transaction(
      [
        prisma.prescription.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.prescription.count({ where }),
      ],
      SNAPSHOT_READ,
    );
    const items: PrescriptionEntryDto[] = [];
    for (const row of rows) items.push(await this.entry(row, user, meta));
    return { items, total };
  }

  /** The printable version of any one version, for those who may read it. */
  async renderPdf(
    id: string,
    user: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<{ filename: string; pdf: Buffer }> {
    const row = await prisma.prescription.findUnique({
      where: { id },
      include: {
        doctor: { select: { userId: true } },
        supersededBy: { select: { id: true } },
        consultation: { select: { bookingReference: true } },
        patient: {
          select: {
            profile: {
              select: {
                firstName: true,
                lastName: true,
                dateOfBirth: true,
                gender: true,
              },
            },
          },
        },
      },
    });
    if (!row) throw new NotFoundError("Prescription", id);
    await this.requireReader(row, row.doctor.userId, user, meta);
    const content = await this.open(row, user, meta, "PRESCRIPTION_PDF_VIEWED");
    // On screen a bad signature is flagged; a printed page would pass as good.
    if (!content.signatureValid) throw new PrescriptionIntegrityError();

    const { bookingReference } = row.consultation;
    const pdf = await renderPdf(
      prescriptionDocument({
        prescription: content,
        doctorName: row.doctorName,
        licenseNumber: row.licenseNumber,
        bookingReference,
        patient: row.patient.profile,
        superseded: row.supersededBy !== null,
        digest: signatureDigest(row.digitalSignature),
      }),
    );
    return {
      filename: `prescription-${bookingReference}-v${row.version}.pdf`,
      pdf,
    };
  }

  /**
   * For whoever is handed a printed prescription (public). Says only whether
   * it is genuine, whether it is still in force, who issued it and when. A
   * wrong digest and an unknown id get the same answer.
   */
  async verify(
    id: string,
    digest: string,
  ): Promise<PrescriptionVerificationDto> {
    const row = await prisma.prescription.findUnique({
      where: { id },
      include: { supersededBy: { select: { id: true } } },
    });
    if (!row) return { valid: false };
    const expected = Buffer.from(signatureDigest(row.digitalSignature), "hex");
    if (!crypto.timingSafeEqual(expected, Buffer.from(digest, "hex"))) {
      return { valid: false };
    }
    try {
      if (!this.signatureHolds(row, this.decrypt(row))) return { valid: false };
    } catch {
      return { valid: false };
    }
    return {
      valid: true,
      doctorName: row.doctorName,
      issuedAt: row.createdAt,
      version: row.version,
      inForce: row.supersededBy === null,
    };
  }

  private async requireReader(
    p: Prescription,
    doctorUserId: string,
    user: RequestingUser,
    meta: RequestMeta,
  ): Promise<void> {
    if (
      p.patientId === user.userId ||
      doctorUserId === user.userId ||
      user.role === UserRole.ADMIN
    ) {
      return;
    }
    // A refusal is audited too (QA-36).
    await this.auditRead(
      "PRESCRIPTION_VIEWED",
      p,
      user,
      meta,
      AuditOutcome.FAILURE,
    );
    throw new ForbiddenError(
      "You do not have permission to view this medical prescription",
    );
  }

  /** Throws when the ciphertext was altered or the key is wrong. */
  private decrypt(p: Prescription) {
    return {
      diagnosis: decryptData(p.diagnosis),
      medications: medicationItemSchema
        .array()
        .parse(JSON.parse(decryptData(p.medications))),
      advice: p.advice === null ? undefined : decryptData(p.advice),
      amendmentReason:
        p.amendmentReason === null ? undefined : decryptData(p.amendmentReason),
    };
  }

  /** Against the licence it was issued under, not the doctor's current one. */
  private signatureHolds(p: Prescription, content: PrescriptionContent) {
    return verifyPrescriptionSignature(
      {
        doctorId: p.doctorId,
        licenseNumber: p.licenseNumber,
        consultationId: p.consultationId,
        patientId: p.patientId,
        diagnosis: content.diagnosis,
        medications: content.medications,
        advice: content.advice ?? null,
        version: p.version,
      },
      { signature: p.digitalSignature, signatureVersion: p.signatureVersion },
    );
  }

  /** Decrypts and checks one version, and audits the read. */
  private async open(
    p: Prescription,
    user: RequestingUser,
    meta: RequestMeta,
    action = "PRESCRIPTION_VIEWED",
  ): Promise<PrescriptionDto> {
    // Decrypt. A failure means the ciphertext was altered (or the key is
    // wrong): withhold the record, never a 500 or a partial view (QA-37).
    let content;
    try {
      content = this.decrypt(p);
    } catch {
      logger.error(
        { prescriptionId: p.id, consultationId: p.consultationId },
        "Prescription failed decryption; withheld",
      );
      await this.auditRead(
        "PRESCRIPTION_INTEGRITY_FAILURE",
        p,
        user,
        meta,
        AuditOutcome.FAILURE,
      );
      throw new PrescriptionIntegrityError();
    }

    const signatureValid = this.signatureHolds(p, content);
    await this.auditRead(action, p, user, meta, AuditOutcome.SUCCESS, {
      signatureValid,
    });
    if (!signatureValid) {
      // Served, but flagged: the reader sees signatureValid=false and the
      // mismatch is on record for investigation.
      logger.warn(
        { prescriptionId: p.id, signatureVersion: p.signatureVersion },
        "Prescription signature did not verify",
      );
      await this.auditRead(
        "PRESCRIPTION_SIGNATURE_INVALID",
        p,
        user,
        meta,
        AuditOutcome.FAILURE,
        { signatureVersion: p.signatureVersion },
      );
    }
    return this.toDto(p, content, signatureValid);
  }

  /** In a list, one damaged record must not hide the others. */
  private async entry(
    p: Prescription,
    user: RequestingUser,
    meta: RequestMeta,
  ): Promise<PrescriptionEntryDto> {
    let prescription: PrescriptionDto | null = null;
    try {
      prescription = await this.open(p, user, meta);
    } catch (err) {
      if (!(err instanceof PrescriptionIntegrityError)) throw err;
    }
    return {
      id: p.id,
      consultationId: p.consultationId,
      version: p.version,
      doctorName: p.doctorName,
      createdAt: p.createdAt,
      prescription,
    };
  }

  private toDto(
    p: Prescription,
    content: PrescriptionContent & { amendmentReason?: string },
    signatureValid: boolean,
  ): PrescriptionDto {
    return {
      id: p.id,
      consultationId: p.consultationId,
      doctorId: p.doctorId,
      doctorName: p.doctorName,
      patientId: p.patientId,
      diagnosis: content.diagnosis,
      medications: content.medications,
      advice: content.advice ?? null,
      version: p.version,
      supersedesId: p.supersedesId,
      amendmentReason: content.amendmentReason ?? null,
      signatureVersion: p.signatureVersion,
      signatureValid,
      createdAt: p.createdAt,
    };
  }

  private async auditIssue(
    action: string,
    userId: string,
    p: Prescription,
    meta: RequestMeta,
  ): Promise<void> {
    prescriptionsIssuedCounter.inc();
    await auditService.record({
      actorId: userId,
      actorRole: UserRole.DOCTOR,
      action,
      resourceType: "Prescription",
      resourceId: p.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: {
        consultationId: p.consultationId,
        doctorId: p.doctorId,
        patientId: p.patientId,
        signatureVersion: p.signatureVersion,
        version: p.version,
        ...(p.supersedesId ? { supersedesId: p.supersedesId } : {}),
      },
    });
  }

  private async auditRead(
    action: string,
    p: Prescription,
    user: RequestingUser,
    meta: RequestMeta,
    outcome: AuditOutcome,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await auditService.record({
      actorId: user.userId,
      actorRole: user.role,
      action,
      resourceType: "Prescription",
      resourceId: p.id,
      outcome,
      ...meta,
      metadata: { consultationId: p.consultationId, ...metadata },
    });
  }
}

export const prescriptionsService = new PrescriptionsService();
