/**
 * Doctor self-verification (Phase 9, decision D1).
 *
 * A doctor fills in a request (registration council and year, plus uploaded
 * licence, degree and government ID documents) and submits it. An
 * administrator approves it, which grants the verified badge, or rejects it
 * with a reason, after which the doctor may start a new request. At most one
 * request per doctor is open (DRAFT or SUBMITTED); a partial unique index
 * enforces that even under concurrent calls. Every transition is a
 * conditional update on the current status, so two reviewers (or a reviewer
 * and the doctor) can't both act on the same request.
 */
import {
  AuditOutcome,
  FileStatus,
  Prisma,
  UserRole,
  VerificationRequestStatus,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/environment.js";
import { auditService } from "../../shared/security/audit.service.js";
import { invalidateSearchCache } from "../search/search-cache.js";
import { notificationsService } from "../notifications/notifications.service.js";
import { sendEmailNotification } from "../../shared/notifications/email-notifier.js";
import { SNAPSHOT_READ } from "../../shared/db/snapshot.js";
import {
  ConflictError,
  DoctorProfileRequiredError,
  EmailNotVerifiedError,
  NotFoundError,
  UnprocessableEntityError,
  VerificationRequestStateError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { doctorWithUserInclude } from "./doctors.repository.js";
import type {
  AdminVerificationQueryInput,
  ApproveVerificationInput,
  CreateVerificationRequestInput,
  RejectVerificationInput,
  RevokeVerificationInput,
  UpdateVerificationRequestInput,
} from "./verification.schemas.js";
import type {
  RequestWithDoctor,
  RequestWithFiles,
} from "./verification.dto.js";

export const VERIFICATION_FILE_PURPOSE = "doctor-verification";

const FILE_FIELDS = [
  "licenseFileId",
  "degreeFileId",
  "governmentIdFileId",
] as const;
type FileField = (typeof FILE_FIELDS)[number];

const filesInclude = {
  licenseFile: true,
  degreeFile: true,
  governmentIdFile: true,
} satisfies Prisma.DoctorVerificationRequestInclude;

const adminInclude = {
  ...filesInclude,
  doctor: {
    select: {
      id: true,
      licenseNumber: true,
      isVerified: true,
      user: {
        select: {
          email: true,
          profile: { select: { firstName: true, lastName: true } },
        },
      },
    },
  },
} satisfies Prisma.DoctorVerificationRequestInclude;

const OPEN = [
  VerificationRequestStatus.DRAFT,
  VerificationRequestStatus.SUBMITTED,
];

/** The required fields a request still lacks before it can be submitted. */
export function missingForSubmission(r: {
  registrationCouncil: string | null;
  registrationYear: number | null;
  licenseFileId: string | null;
  degreeFileId: string | null;
  governmentIdFileId: string | null;
}): string[] {
  const missing: string[] = [];
  if (!r.registrationCouncil) missing.push("registrationCouncil");
  if (r.registrationYear === null) missing.push("registrationYear");
  for (const field of FILE_FIELDS) if (!r[field]) missing.push(field);
  return missing;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}

function appLink(path: string): string {
  return `${env.APP_PUBLIC_URL}${path}`;
}

export class VerificationService {
  private async doctorOf(userId: string) {
    const doctor = await prisma.doctor.findUnique({
      where: { userId },
      include: doctorWithUserInclude,
    });
    if (!doctor) throw new DoctorProfileRequiredError();
    return doctor;
  }

  private async ownRequest(doctorId: string, id: string) {
    const request = await prisma.doctorVerificationRequest.findUnique({
      where: { id },
      include: filesInclude,
    });
    // Someone else's request is reported exactly like a missing one.
    if (!request || request.doctorId !== doctorId) {
      throw new NotFoundError("Verification request", id);
    }
    return request;
  }

  /**
   * Checks the documents a request points at: each must be the doctor's own
   * upload for this purpose, still usable, and different from the others.
   * With `requireReady`, every one must have finished uploading.
   */
  private async checkDocuments(
    userId: string,
    ids: Partial<Record<FileField, string | null>>,
    requireReady: boolean,
  ): Promise<void> {
    const given = FILE_FIELDS.filter((f) => ids[f]).map((f) => ({
      field: f,
      id: ids[f]!,
    }));
    if (new Set(given.map((g) => g.id)).size !== given.length) {
      throw new UnprocessableEntityError(
        "Each document must be a different file",
      );
    }
    if (given.length === 0) return;

    const files = await prisma.fileUpload.findMany({
      where: { id: { in: given.map((g) => g.id) } },
      select: { id: true, ownerId: true, purpose: true, status: true },
    });
    const byId = new Map(files.map((f) => [f.id, f]));
    for (const { field, id } of given) {
      const file = byId.get(id);
      if (!file || file.ownerId !== userId) {
        throw new UnprocessableEntityError(
          `${field} is not one of your files`,
          {
            field,
          },
        );
      }
      if (file.purpose !== VERIFICATION_FILE_PURPOSE) {
        throw new UnprocessableEntityError(
          `${field} must be uploaded with purpose ${VERIFICATION_FILE_PURPOSE}`,
          { field },
        );
      }
      const usable: FileStatus[] = requireReady
        ? [FileStatus.READY]
        : [FileStatus.READY, FileStatus.PENDING];
      if (!usable.includes(file.status)) {
        throw new UnprocessableEntityError(
          requireReady && file.status === FileStatus.PENDING
            ? `${field} has not finished uploading`
            : `${field} can't be used (${file.status.toLowerCase()})`,
          { field, status: file.status },
        );
      }
    }
  }

  private audit(
    actor: { id: string; role: UserRole },
    action: string,
    requestId: string,
    meta: RequestMeta,
    metadata?: Record<string, unknown>,
  ) {
    return auditService.record({
      actorId: actor.id,
      actorRole: actor.role,
      action,
      resourceType: "DoctorVerificationRequest",
      resourceId: requestId,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata,
    });
  }

  // ---- the doctor ---------------------------------------------------------

  async create(
    userId: string,
    input: CreateVerificationRequestInput,
    meta: RequestMeta = {},
  ): Promise<RequestWithFiles> {
    const doctor = await this.doctorOf(userId);
    if (doctor.isVerified) {
      throw new ConflictError("Your profile is already verified");
    }
    const open = await prisma.doctorVerificationRequest.findFirst({
      where: { doctorId: doctor.id, status: { in: OPEN } },
      select: { id: true, status: true },
    });
    if (open) {
      throw new ConflictError(
        `You already have an open verification request (${open.status.toLowerCase()})`,
        { requestId: open.id },
      );
    }
    await this.checkDocuments(userId, input, false);

    let request: RequestWithFiles;
    try {
      request = await prisma.doctorVerificationRequest.create({
        data: { doctorId: doctor.id, ...input },
        include: filesInclude,
      });
    } catch (err) {
      // A concurrent create won the one-open-request index.
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          "You already have an open verification request",
        );
      }
      throw err;
    }
    await this.audit(
      { id: userId, role: UserRole.DOCTOR },
      "DOCTOR_VERIFICATION_DRAFTED",
      request.id,
      meta,
    );
    return request;
  }

  async listOwn(userId: string): Promise<RequestWithFiles[]> {
    const doctor = await this.doctorOf(userId);
    return prisma.doctorVerificationRequest.findMany({
      where: { doctorId: doctor.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: filesInclude,
      take: 50,
    });
  }

  async getOwn(userId: string, id: string): Promise<RequestWithFiles> {
    const doctor = await this.doctorOf(userId);
    return this.ownRequest(doctor.id, id);
  }

  async update(
    userId: string,
    id: string,
    input: UpdateVerificationRequestInput,
    meta: RequestMeta = {},
  ): Promise<RequestWithFiles> {
    const doctor = await this.doctorOf(userId);
    const current = await this.ownRequest(doctor.id, id);
    if (current.status !== VerificationRequestStatus.DRAFT) {
      throw new VerificationRequestStateError(
        `A ${current.status.toLowerCase()} request can't be edited`,
      );
    }
    await this.checkDocuments(userId, input, false);

    // Conditional on DRAFT: a concurrent submit wins and this edit is refused.
    const { count } = await prisma.doctorVerificationRequest.updateMany({
      where: { id, status: VerificationRequestStatus.DRAFT },
      data: input,
    });
    if (count === 0) {
      throw new VerificationRequestStateError(
        "The request was submitted while you were editing it",
      );
    }
    await this.audit(
      { id: userId, role: UserRole.DOCTOR },
      "DOCTOR_VERIFICATION_UPDATED",
      id,
      meta,
      { changedFields: Object.keys(input) },
    );
    return this.ownRequest(doctor.id, id);
  }

  /**
   * Sends a complete draft for review. Needs a verified email, every field,
   * and every document fully uploaded. The licence number is copied from the
   * profile now, so the reviewer approves exactly the number they checked.
   */
  async submit(
    userId: string,
    id: string,
    emailVerified: boolean,
    meta: RequestMeta = {},
  ): Promise<RequestWithFiles> {
    if (!emailVerified) throw new EmailNotVerifiedError();
    const doctor = await this.doctorOf(userId);
    if (doctor.isVerified) {
      throw new ConflictError("Your profile is already verified");
    }
    const current = await this.ownRequest(doctor.id, id);
    if (current.status !== VerificationRequestStatus.DRAFT) {
      throw new VerificationRequestStateError(
        current.status === VerificationRequestStatus.SUBMITTED
          ? "This request is already waiting for review"
          : `A ${current.status.toLowerCase()} request can't be submitted`,
      );
    }
    const missing = missingForSubmission(current);
    if (missing.length > 0) {
      throw new UnprocessableEntityError(
        `Complete the request before submitting it: ${missing.join(", ")}`,
        { missing },
      );
    }
    await this.checkDocuments(userId, current, true);

    // Conditional on exactly the values checked above, so an edit that lands
    // in between can't slip an unchecked or missing document past them.
    const { count } = await prisma.doctorVerificationRequest.updateMany({
      where: {
        id,
        status: VerificationRequestStatus.DRAFT,
        registrationCouncil: current.registrationCouncil,
        registrationYear: current.registrationYear,
        licenseFileId: current.licenseFileId,
        degreeFileId: current.degreeFileId,
        governmentIdFileId: current.governmentIdFileId,
      },
      data: {
        status: VerificationRequestStatus.SUBMITTED,
        submittedAt: new Date(),
        licenseNumber: doctor.licenseNumber,
      },
    });
    if (count === 0) {
      throw new VerificationRequestStateError(
        "The request changed while it was being submitted. Reload it and try again.",
      );
    }
    await this.audit(
      { id: userId, role: UserRole.DOCTOR },
      "DOCTOR_VERIFICATION_SUBMITTED",
      id,
      meta,
    );
    return this.ownRequest(doctor.id, id);
  }

  // ---- administrators -----------------------------------------------------

  async listForAdmin(filters: AdminVerificationQueryInput) {
    const where: Prisma.DoctorVerificationRequestWhereInput = {
      status: filters.status,
      doctorId: filters.doctorId,
    };
    // The waiting queue is first come, first served; history is newest first.
    const orderBy: Prisma.DoctorVerificationRequestOrderByWithRelationInput[] =
      filters.status === VerificationRequestStatus.SUBMITTED
        ? [{ submittedAt: "asc" }, { id: "asc" }]
        : [{ updatedAt: "desc" }, { id: "desc" }];
    const [total, requests] = await prisma.$transaction(
      [
        prisma.doctorVerificationRequest.count({ where }),
        prisma.doctorVerificationRequest.findMany({
          where,
          orderBy,
          skip: (filters.page - 1) * filters.limit,
          take: filters.limit,
          include: adminInclude,
        }),
      ],
      SNAPSHOT_READ,
    );
    return { total, requests: requests as RequestWithDoctor[] };
  }

  async getForAdmin(id: string): Promise<RequestWithDoctor> {
    const request = await prisma.doctorVerificationRequest.findUnique({
      where: { id },
      include: adminInclude,
    });
    if (!request) throw new NotFoundError("Verification request", id);
    return request;
  }

  /**
   * Approves a submitted request and grants the badge, in one transaction.
   * The badge is granted only if the profile still has the licence number
   * that was submitted; otherwise nothing changes and the reviewer is told.
   */
  async approve(
    adminId: string,
    id: string,
    input: ApproveVerificationInput,
    meta: RequestMeta = {},
  ): Promise<RequestWithDoctor> {
    const request = await this.getForAdmin(id);
    await prisma.$transaction(async (tx) => {
      const reviewed = await tx.doctorVerificationRequest.updateMany({
        where: { id, status: VerificationRequestStatus.SUBMITTED },
        data: {
          status: VerificationRequestStatus.APPROVED,
          reviewedById: adminId,
          reviewedAt: new Date(),
        },
      });
      if (reviewed.count === 0) {
        throw new VerificationRequestStateError(
          `Only a submitted request can be approved (this one is ${request.status.toLowerCase()})`,
        );
      }
      const granted = await tx.doctor.updateMany({
        where: {
          id: request.doctorId,
          licenseNumber: request.licenseNumber ?? undefined,
        },
        data: { isVerified: true },
      });
      if (granted.count === 0) {
        throw new VerificationRequestStateError(
          "The doctor changed their licence number after submitting. Reject this request so they can submit again.",
        );
      }
    });

    await this.audit(
      { id: adminId, role: UserRole.ADMIN },
      "DOCTOR_VERIFICATION_APPROVED",
      id,
      meta,
      { doctorId: request.doctorId, note: input.note },
    );
    await invalidateSearchCache("doctor verified");
    await sendEmailNotification({
      to: request.doctor.user.email,
      template: "doctor-verification-approved",
      vars: {
        firstName: request.doctor.user.profile?.firstName || "Doctor",
        profileUrl: appLink("/doctor/profile"),
      },
      jobId: `verification-approved.${id}`,
    });
    await notificationsService.queue({
      kind: "verification.decided",
      doctorId: request.doctorId,
      outcome: "APPROVED",
      ref: id,
    });
    return this.getForAdmin(id);
  }

  async reject(
    adminId: string,
    id: string,
    input: RejectVerificationInput,
    meta: RequestMeta = {},
  ): Promise<RequestWithDoctor> {
    const request = await this.getForAdmin(id);
    const { count } = await prisma.doctorVerificationRequest.updateMany({
      where: { id, status: VerificationRequestStatus.SUBMITTED },
      data: {
        status: VerificationRequestStatus.REJECTED,
        reviewedById: adminId,
        reviewedAt: new Date(),
        rejectionReason: input.reason,
      },
    });
    if (count === 0) {
      throw new VerificationRequestStateError(
        `Only a submitted request can be rejected (this one is ${request.status.toLowerCase()})`,
      );
    }
    await this.audit(
      { id: adminId, role: UserRole.ADMIN },
      "DOCTOR_VERIFICATION_REJECTED",
      id,
      meta,
      { doctorId: request.doctorId, reason: input.reason },
    );
    await sendEmailNotification({
      to: request.doctor.user.email,
      template: "doctor-verification-rejected",
      vars: {
        firstName: request.doctor.user.profile?.firstName || "Doctor",
        reason: input.reason,
        requestUrl: appLink("/doctor/verification"),
      },
      jobId: `verification-rejected.${id}`,
    });
    await notificationsService.queue({
      kind: "verification.decided",
      doctorId: request.doctorId,
      outcome: "REJECTED",
      ref: id,
    });
    return this.getForAdmin(id);
  }

  /** Removes a doctor's badge (e.g. a licence lapsed). They may apply again. */
  async revoke(
    adminId: string,
    doctorId: string,
    input: RevokeVerificationInput,
    meta: RequestMeta = {},
  ) {
    const doctor = await prisma.doctor.findUnique({
      where: { id: doctorId },
      include: doctorWithUserInclude,
    });
    if (!doctor) throw new NotFoundError("Doctor", doctorId);
    const { count } = await prisma.doctor.updateMany({
      where: { id: doctorId, isVerified: true },
      data: { isVerified: false },
    });
    if (count === 0) {
      throw new ConflictError("This doctor is not verified");
    }
    await auditService.record({
      actorId: adminId,
      actorRole: UserRole.ADMIN,
      action: "DOCTOR_VERIFICATION_REVOKED",
      resourceType: "Doctor",
      resourceId: doctorId,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: { reason: input.reason },
    });
    await invalidateSearchCache("doctor verification revoked");
    const revokedAt = Date.now();
    await notificationsService.queue({
      kind: "verification.decided",
      doctorId,
      outcome: "REVOKED",
      ref: String(revokedAt),
    });
    await sendEmailNotification({
      to: doctor.user.email,
      template: "doctor-verification-revoked",
      vars: {
        firstName: doctor.user.profile?.firstName || "Doctor",
        reason: input.reason,
        requestUrl: appLink("/doctor/verification"),
      },
      jobId: `verification-revoked.${doctorId}.${revokedAt}`,
    });
    return prisma.doctor.findUniqueOrThrow({
      where: { id: doctorId },
      include: doctorWithUserInclude,
    });
  }
}

export const verificationService = new VerificationService();
