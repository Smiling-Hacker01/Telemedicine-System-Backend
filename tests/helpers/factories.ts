import { randomUUID } from "node:crypto";
import {
  ConsultationStatus,
  ConsultationType,
  PaymentStatus,
  Prisma,
  SlotStatus,
  UserRole,
  VerificationRequestStatus,
  type AvailabilitySlot,
  type Consultation,
  type Doctor,
  type Payment,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { getObjectStorage } from "../../src/infrastructure/storage/object-storage.js";
import { hashPassword } from "../../src/shared/security/hash.js";
import { generateMfaSecret } from "../../src/shared/security/totp.js";
import { generateRecoveryCodes } from "../../src/shared/security/recovery-codes.js";
import { sealNote } from "../../src/modules/consultations/notes-crypto.js";

/** Password every factory-created user can log in with. */
export const TEST_PASSWORD = "SecurePass123!";

let cachedHash: Promise<string> | undefined;
function testPasswordHash(): Promise<string> {
  cachedHash ??= hashPassword(TEST_PASSWORD);
  return cachedHash;
}

/** Short unique tag so parallel test files never collide on unique columns. */
export function uniqueTag(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

export function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * 60_000);
}

export interface CreatedDoctor {
  user: User;
  doctor: Doctor;
}

/**
 * Tracks every row a test file creates and deletes them in foreign-key-safe order.
 * One instance per test file; call `cleanup()` in `afterAll`.
 */
export class TestData {
  private readonly userIds = new Set<string>();
  private readonly idempotencyKeys = new Set<string>();

  trackUser(id: string): void {
    this.userIds.add(id);
  }

  trackIdempotencyKey(key: string): void {
    this.idempotencyKeys.add(key);
  }

  async createUser(
    opts: {
      role?: UserRole;
      email?: string;
      firstName?: string;
      lastName?: string;
      isActive?: boolean;
      phone?: string;
      /** Defaults to true: most tests need a fully usable account. */
      emailVerified?: boolean;
    } = {},
  ): Promise<User> {
    const tag = uniqueTag();
    const user = await prisma.user.create({
      data: {
        email: (opts.email ?? `user.${tag}@test.amrutam.local`).toLowerCase(),
        passwordHash: await testPasswordHash(),
        role: opts.role ?? UserRole.PATIENT,
        isActive: opts.isActive ?? true,
        isEmailVerified: opts.emailVerified ?? true,
        profile: {
          create: {
            firstName: opts.firstName ?? "Test",
            lastName: opts.lastName ?? `User${tag.slice(0, 4)}`,
            phone: opts.phone,
          },
        },
      },
    });
    this.trackUser(user.id);
    return user;
  }

  createPatient(
    opts: { email?: string; isActive?: boolean; emailVerified?: boolean } = {},
  ) {
    return this.createUser({ ...opts, role: UserRole.PATIENT });
  }

  createAdmin(opts: { email?: string } = {}) {
    return this.createUser({ ...opts, role: UserRole.ADMIN });
  }

  async createDoctor(
    opts: {
      verified?: boolean;
      fee?: number;
      specialties?: string[];
      experienceYears?: number;
      /** Sets totalReviews too (1 unless given): a rating needs reviews. */
      rating?: number;
      totalReviews?: number;
      bio?: string;
      firstName?: string;
      lastName?: string;
      emailVerified?: boolean;
    } = {},
  ): Promise<CreatedDoctor> {
    const user = await this.createUser({
      role: UserRole.DOCTOR,
      firstName: opts.firstName ?? "Doc",
      lastName: opts.lastName,
      emailVerified: opts.emailVerified,
    });
    const doctor = await prisma.doctor.create({
      data: {
        userId: user.id,
        licenseNumber: `LIC-${uniqueTag()}`,
        specialties: opts.specialties ?? ["General Medicine"],
        experienceYears: opts.experienceYears ?? 5,
        consultationFee: new Prisma.Decimal(opts.fee ?? 500),
        isVerified: opts.verified ?? true,
        ...(opts.rating !== undefined
          ? {
              rating: new Prisma.Decimal(opts.rating),
              totalReviews: opts.totalReviews ?? 1,
            }
          : {}),
        bio: opts.bio,
      },
    });
    return { user, doctor };
  }

  async createSlot(opts: {
    doctorId: string;
    startsInMinutes?: number;
    durationMinutes?: number;
    status?: SlotStatus;
  }): Promise<AvailabilitySlot> {
    const start = minutesFromNow(opts.startsInMinutes ?? 24 * 60);
    const end = new Date(
      start.getTime() + (opts.durationMinutes ?? 30) * 60_000,
    );
    return prisma.availabilitySlot.create({
      data: {
        doctorId: opts.doctorId,
        startTime: start,
        endTime: end,
        status: opts.status ?? SlotStatus.AVAILABLE,
      },
    });
  }

  /**
   * Inserts a consultation + payment directly (bypassing the booking service),
   * for tests that need a booking in a specific state.
   */
  async createBooking(opts: {
    patientId: string;
    doctor: Doctor;
    slot: AvailabilitySlot;
    status?: ConsultationStatus;
    consultationType?: ConsultationType;
    paymentStatus?: PaymentStatus;
    /** Plaintext; stored encrypted, as the booking service stores it. */
    notes?: string;
    /** Plaintext; stored encrypted, as the notes endpoint stores it. */
    clinicalNotes?: string;
    actualEndTime?: Date;
    /** Defaults to null, i.e. createdAt + PAYMENT_HOLD_MINUTES. */
    paymentDueAt?: Date;
    /** The provider's id of the payment. */
    transactionId?: string;
  }): Promise<{ consultation: Consultation; payment: Payment }> {
    const status = opts.status ?? ConsultationStatus.PENDING_PAYMENT;
    const active = status !== ConsultationStatus.CANCELLED;
    await prisma.availabilitySlot.update({
      where: { id: opts.slot.id },
      data: { status: active ? SlotStatus.BOOKED : opts.slot.status },
    });
    const consultation = await prisma.consultation.create({
      data: {
        bookingReference: `AMR-TEST-${uniqueTag().toUpperCase()}`,
        patientId: opts.patientId,
        doctorId: opts.doctor.id,
        slotId: opts.slot.id,
        activeSlotId: active ? opts.slot.id : null,
        paymentDueAt: opts.paymentDueAt,
        status,
        consultationType: opts.consultationType ?? ConsultationType.VIDEO,
        scheduledStartTime: opts.slot.startTime,
        scheduledEndTime: opts.slot.endTime,
        actualEndTime: opts.actualEndTime,
        notes: sealNote(opts.notes),
        clinicalNotes: sealNote(opts.clinicalNotes),
      },
    });
    const paymentStatus = opts.paymentStatus ?? PaymentStatus.INITIATED;
    const paid =
      paymentStatus === PaymentStatus.SUCCESS ||
      paymentStatus === PaymentStatus.REFUND_PENDING ||
      paymentStatus === PaymentStatus.REFUNDED;
    const payment = await prisma.payment.create({
      data: {
        consultationId: consultation.id,
        amount: opts.doctor.consultationFee,
        currency: "INR",
        status: paymentStatus,
        transactionId: opts.transactionId,
        paidAt: paid ? new Date() : null,
        refundedAmount:
          paymentStatus === PaymentStatus.REFUNDED
            ? opts.doctor.consultationFee
            : 0,
        idempotencyKey: `pay_test_${uniqueTag()}`,
      },
    });
    return { consultation, payment };
  }

  /**
   * A verification request already SUBMITTED (documents optional), for tests
   * that start at the review step.
   */
  async createSubmittedRequest(doctor: Doctor) {
    return prisma.doctorVerificationRequest.create({
      data: {
        doctorId: doctor.id,
        status: VerificationRequestStatus.SUBMITTED,
        registrationCouncil: "Test Medical Council",
        registrationYear: 2015,
        licenseNumber: doctor.licenseNumber,
        submittedAt: new Date(),
      },
    });
  }

  /**
   * A user with MFA fully enabled, stored exactly as production stores it
   * (encrypted secret, hashed recovery codes). Returns the plaintext secret
   * and recovery codes for the test to use.
   */
  async createMfaUser(opts: Parameters<TestData["createUser"]>[0] = {}) {
    const user = await this.createUser(opts);
    const mfa = generateMfaSecret(user.email);
    const { codes, hashes } = generateRecoveryCodes();
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        mfaEnabled: true,
        mfaSecret: mfa.encryptedSecret,
        mfaRecoveryCodes: hashes,
      },
    });
    return { user: updated, secret: mfa.secretBase32, recoveryCodes: codes };
  }

  async cleanup(): Promise<void> {
    const userIds = [...this.userIds];
    if (userIds.length > 0) {
      const doctors = await prisma.doctor.findMany({
        where: { userId: { in: userIds } },
        select: { id: true },
      });
      const doctorIds = doctors.map((d) => d.id);
      const consultationScope: Prisma.ConsultationWhereInput = {
        OR: [{ patientId: { in: userIds } }, { doctorId: { in: doctorIds } }],
      };
      // Reviews hold their consultation and doctor (Phase 13); notifications
      // and preferences cascade from User.
      await prisma.review.deleteMany({
        where: { consultation: consultationScope },
      });
      await prisma.prescription.deleteMany({
        where: { consultation: consultationScope },
      });
      await prisma.paymentWebhookEvent.deleteMany({
        where: { payment: { consultation: consultationScope } },
      });
      const byPayment = { payment: { consultation: consultationScope } };
      await prisma.doctorLedgerEntry.deleteMany({ where: byPayment });
      await prisma.payout.deleteMany({
        where: { doctorId: { in: doctorIds } },
      });
      await prisma.refund.deleteMany({ where: byPayment });
      await prisma.dispute.deleteMany({ where: byPayment });
      const invoices = await prisma.invoice.findMany({
        where: { ...byPayment, objectKey: { not: null } },
        select: { objectKey: true },
      });
      await Promise.all(
        invoices.map((i) => getObjectStorage().delete(i.objectKey!)),
      );
      await prisma.invoice.deleteMany({ where: byPayment });
      await prisma.payment.deleteMany({
        where: { consultation: consultationScope },
      });
      await prisma.consultation.deleteMany({ where: consultationScope });
      await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
      // Doctor, Profile and AvailabilitySlot rows cascade from User.
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (this.idempotencyKeys.size > 0) {
      await prisma.idempotencyRecord.deleteMany({
        where: { key: { in: [...this.idempotencyKeys] } },
      });
    }
    this.userIds.clear();
    this.idempotencyKeys.clear();
  }
}
