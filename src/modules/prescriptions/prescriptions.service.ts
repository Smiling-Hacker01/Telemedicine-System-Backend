import { UserRole, AuditOutcome, ConsultationStatus } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import { encryptData, decryptData } from "../../shared/security/crypto.js";
import { auditService } from "../../shared/security/audit.service.js";
import { prescriptionsIssuedCounter } from "../../infrastructure/observability/metrics.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { isUniqueViolation } from "../../shared/db/transaction-retry.js";
import {
  ConflictError,
  NotFoundError,
  ForbiddenError,
  PrescriptionIntegrityError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import {
  CreatePrescriptionInput,
  MedicationItem,
  medicationItemSchema,
} from "./prescriptions.schemas.js";
import {
  signPrescription,
  verifyPrescriptionSignature,
} from "./prescription-signature.js";
import type { PrescriptionDto } from "./prescriptions.dto.js";

type RequestingUser = { userId: string; role: UserRole };

const IMMUTABLE_MESSAGE =
  "A prescription has already been issued for this consultation and is immutable";

export class PrescriptionsService {
  async createPrescription(
    userId: string,
    input: CreatePrescriptionInput,
    meta: RequestMeta = {},
  ): Promise<PrescriptionDto> {
    // 1. Fetch consultation
    const consultation = await prisma.consultation.findUnique({
      where: { id: input.consultationId },
      include: {
        doctor: { select: { userId: true, licenseNumber: true } },
        prescription: { select: { id: true } },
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

    // 4. Immutability check: Only 1 prescription per consultation
    if (consultation.prescription) {
      throw new ConflictError(IMMUTABLE_MESSAGE);
    }

    // 5. Sign the plaintext (QA-37: signature v2, dedicated key), then
    // encrypt the PHI (AES-256-GCM).
    const version = 1;
    const advice = input.advice ?? null;
    const { signature, signatureVersion } = signPrescription({
      doctorId: consultation.doctorId,
      licenseNumber: consultation.doctor.licenseNumber,
      consultationId: consultation.id,
      patientId: consultation.patientId,
      diagnosis: input.diagnosis,
      medications: input.medications,
      advice,
      version,
    });

    // 6. Persist. The unique consultationId settles a race between two
    // concurrent issues: the loser gets the same 409 as a late retry.
    let prescription;
    try {
      prescription = await prisma.prescription.create({
        data: {
          consultationId: consultation.id,
          doctorId: consultation.doctorId,
          patientId: consultation.patientId,
          diagnosis: encryptData(input.diagnosis),
          medications: encryptData(JSON.stringify(input.medications)),
          advice: advice === null ? null : encryptData(advice),
          digitalSignature: signature,
          signatureVersion,
          version,
          isImmutable: true,
        },
      });
    } catch (err) {
      if (isUniqueViolation(err, "consultationId")) {
        throw new ConflictError(IMMUTABLE_MESSAGE);
      }
      throw err;
    }

    prescriptionsIssuedCounter.inc();

    await auditService.record({
      actorId: userId,
      actorRole: UserRole.DOCTOR,
      action: "PRESCRIPTION_ISSUED",
      resourceType: "Prescription",
      resourceId: prescription.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: {
        consultationId: consultation.id,
        doctorId: consultation.doctorId,
        patientId: consultation.patientId,
        signatureVersion,
      },
    });

    // The issuing doctor gets the plaintext back.
    return {
      id: prescription.id,
      consultationId: prescription.consultationId,
      doctorId: prescription.doctorId,
      patientId: prescription.patientId,
      diagnosis: input.diagnosis,
      medications: input.medications,
      advice,
      version: prescription.version,
      signatureVersion: prescription.signatureVersion,
      signatureValid: true,
      createdAt: prescription.createdAt,
    };
  }

  async getPrescriptionByConsultationId(
    consultationId: string,
    requestingUser: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<PrescriptionDto> {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      include: {
        doctor: { select: { userId: true, licenseNumber: true } },
        prescription: true,
      },
    });

    if (!consultation || !consultation.prescription) {
      throw new NotFoundError("Prescription for consultation", consultationId);
    }
    const p = consultation.prescription;

    const audit = (
      action: string,
      outcome: AuditOutcome,
      metadata: Record<string, unknown> = {},
    ) =>
      auditService.record({
        actorId: requestingUser.userId,
        actorRole: requestingUser.role,
        action,
        resourceType: "Prescription",
        resourceId: p.id,
        outcome,
        ...meta,
        metadata: { consultationId, ...metadata },
      });

    // Strict authorization; a refusal is audited too (QA-36).
    const allowed =
      consultation.patientId === requestingUser.userId ||
      consultation.doctor.userId === requestingUser.userId ||
      requestingUser.role === UserRole.ADMIN;
    if (!allowed) {
      await audit("PRESCRIPTION_VIEWED", AuditOutcome.FAILURE);
      throw new ForbiddenError(
        "You do not have permission to view this medical prescription",
      );
    }

    // Decrypt. A failure means the ciphertext was altered (or the key is
    // wrong): withhold the record, never a 500 or a partial view (QA-37).
    let diagnosis: string;
    let medications: MedicationItem[];
    let advice: string | null;
    try {
      diagnosis = decryptData(p.diagnosis);
      medications = medicationItemSchema
        .array()
        .parse(JSON.parse(decryptData(p.medications)));
      advice = p.advice === null ? null : decryptData(p.advice);
    } catch {
      logger.error(
        { prescriptionId: p.id, consultationId },
        "Prescription failed decryption; withheld",
      );
      await audit("PRESCRIPTION_INTEGRITY_FAILURE", AuditOutcome.FAILURE);
      throw new PrescriptionIntegrityError();
    }

    const signatureValid = verifyPrescriptionSignature(
      {
        doctorId: p.doctorId,
        licenseNumber: consultation.doctor.licenseNumber,
        consultationId: p.consultationId,
        patientId: p.patientId,
        diagnosis,
        medications,
        advice,
        version: p.version,
      },
      { signature: p.digitalSignature, signatureVersion: p.signatureVersion },
    );
    await audit("PRESCRIPTION_VIEWED", AuditOutcome.SUCCESS, {
      signatureValid,
    });
    if (!signatureValid) {
      // Served, but flagged: the reader sees signatureValid=false and the
      // mismatch is on record for investigation.
      logger.warn(
        { prescriptionId: p.id, signatureVersion: p.signatureVersion },
        "Prescription signature did not verify",
      );
      await audit("PRESCRIPTION_SIGNATURE_INVALID", AuditOutcome.FAILURE, {
        signatureVersion: p.signatureVersion,
      });
    }

    return {
      id: p.id,
      consultationId: p.consultationId,
      doctorId: p.doctorId,
      patientId: p.patientId,
      diagnosis,
      medications,
      advice,
      version: p.version,
      signatureVersion: p.signatureVersion,
      signatureValid,
      createdAt: p.createdAt,
    };
  }
}

export const prescriptionsService = new PrescriptionsService();
