/**
 * The pre-visit form (Phase 11): the patient answers it once, before the
 * booked start; the doctor reads it in the consultation. Stored encrypted.
 */
import { ConsultationStatus } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  ForbiddenError,
  IntakeAlreadySubmittedError,
  IntakeClosedError,
  NotFoundError,
  RecordIntegrityError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { decryptData, encryptData } from "../../shared/security/crypto.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import {
  intakeAnswersSchema,
  type IntakeAnswers,
} from "./consultations.schemas.js";
import {
  auditParty,
  requireParty,
  type RequestingUser,
} from "./party-access.js";

export interface Intake extends IntakeAnswers {
  consultationId: string;
  submittedAt: Date;
}

export class IntakeService {
  constructor(private readonly clock: Clock = systemClock) {}

  async submit(
    consultationId: string,
    user: RequestingUser,
    answers: IntakeAnswers,
    meta: RequestMeta = {},
  ): Promise<Intake> {
    const action = "CONSULTATION_INTAKE_SUBMITTED";
    const { party } = await requireParty(consultationId, user, action, meta);
    if (party !== "PATIENT") {
      throw new ForbiddenError("The patient fills in the intake form");
    }

    const submittedAt = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM consultations WHERE id = ${consultationId}::uuid FOR UPDATE`;
        const c = await tx.consultation.findUniqueOrThrow({
          where: { id: consultationId },
          select: { status: true, scheduledStartTime: true, intake: true },
        });
        if (c.intake) throw new IntakeAlreadySubmittedError();
        const now = this.clock.now();
        if (
          c.status !== ConsultationStatus.PENDING_PAYMENT &&
          c.status !== ConsultationStatus.SCHEDULED
        ) {
          throw new IntakeClosedError(
            `The intake form is closed: this consultation is ${c.status}`,
          );
        }
        if (now.getTime() >= c.scheduledStartTime.getTime()) {
          throw new IntakeClosedError(
            "The intake form closes when the consultation is due to start",
          );
        }
        await tx.consultationIntake.create({
          data: {
            consultationId,
            payload: encryptData(JSON.stringify(answers)),
            submittedAt: now,
          },
        });
        return now;
      }, TX_LIMITS),
    );

    await auditParty(action, consultationId, user, meta);
    return { consultationId, ...answers, submittedAt };
  }

  async get(
    consultationId: string,
    user: RequestingUser,
    meta: RequestMeta = {},
  ): Promise<Intake> {
    const action = "CONSULTATION_INTAKE_VIEWED";
    const { party } = await requireParty(consultationId, user, action, meta);
    const row = await prisma.consultationIntake.findUnique({
      where: { consultationId },
    });
    if (!row) throw new NotFoundError("Intake form");

    let answers: IntakeAnswers;
    try {
      answers = intakeAnswersSchema.parse(JSON.parse(decryptData(row.payload)));
    } catch {
      logger.error(
        { consultationId },
        "Intake form failed its integrity check",
      );
      await auditParty(action, consultationId, user, meta, {
        outcome: "FAILURE",
        metadata: { party, reason: "INTEGRITY" },
      });
      throw new RecordIntegrityError();
    }
    await auditParty(action, consultationId, user, meta, {
      metadata: { party },
    });
    return { consultationId, ...answers, submittedAt: row.submittedAt };
  }
}

export const intakeService = new IntakeService();
