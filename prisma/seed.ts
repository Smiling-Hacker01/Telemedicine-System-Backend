import {
  PrismaClient,
  UserRole,
  SlotStatus,
  ConsultationStatus,
  PaymentStatus,
  Gender,
  BloodGroup,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { encryptData } from "../src/shared/security/crypto.js";
import { signPrescription } from "../src/modules/prescriptions/prescription-signature.js";
import { env } from "../src/config/environment.js";
import { zonedTimeToUtc } from "../src/shared/utils/timezone.js";

/**
 * Idempotent: every record is keyed on a stable natural key (email, licence,
 * doctor + slot times, booking reference), so running the seed again changes
 * nothing (QA-47b). Times are local to DEFAULT_TIMEZONE.
 */
const DEMO_BOOKING_REFERENCE = "AMR-20261019-DEMO01";

/** The calendar date (YYYY-MM-DD) in `tz`, `dayOffset` days from today. */
function localDate(dayOffset: number, tz: string): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(
    new Date(),
  );
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + dayOffset)).toISOString().slice(0, 10);
}

const prisma = new PrismaClient();

async function main() {
  console.log("Seeding Amrutam Telemedicine database...");

  const passwordHash = await bcrypt.hash("AmrutamSecure2026!", 10);

  // 1. Admin Account
  const admin = await prisma.user.upsert({
    where: { email: "admin@amrutam.co.in" },
    update: {},
    create: {
      email: "admin@amrutam.co.in",
      passwordHash,
      // Seeded accounts are ready to use (Phase 9 email verification).
      isEmailVerified: true,
      passwordHistory: { create: { passwordHash } },
      role: UserRole.ADMIN,
      profile: {
        create: {
          firstName: "System",
          lastName: "Administrator",
          phone: "+919999900001",
        },
      },
    },
  });
  console.log(`✓ Seeded Admin: ${admin.email}`);

  // 2. Verified Doctors
  const doctorsData = [
    {
      email: "dr.sharma@amrutam.co.in",
      firstName: "Dr. Vaidya",
      lastName: "Sharma",
      licenseNumber: "AYUR-DL-2015-8841",
      specialties: ["Ayurveda", "Panchakarma", "Digestive Health"],
      experienceYears: 14,
      consultationFee: 750.0,
      bio: "Senior Ayurvedic physician specializing in holistic gut microbiome restoration, chronic acidity, and classical Panchakarma detoxification protocols.",
    },
    {
      email: "dr.ananya@amrutam.co.in",
      firstName: "Dr. Ananya",
      lastName: "Iyer",
      licenseNumber: "AYUR-KA-2018-9120",
      specialties: ["Ayurveda", "Dermatology", "Stress Management"],
      experienceYears: 9,
      consultationFee: 600.0,
      bio: "Specialist in Ayurvedic skin therapies, hormonal balance, lifestyle counseling, and chronic eczema management.",
    },
    {
      email: "dr.rajesh@amrutam.co.in",
      firstName: "Dr. Rajesh",
      lastName: "Mehta",
      licenseNumber: "AYUR-MH-2012-6502",
      specialties: ["Ayurveda", "Joint & Spine Care", "Geriatric Wellness"],
      experienceYears: 16,
      consultationFee: 850.0,
      bio: "Expert Ayurvedic orthopedics consultant focusing on arthritis, spondylosis, and herbal pain management without steroid intervention.",
    },
  ];

  const seededDoctors: Array<{
    id: string;
    userId: string;
    email: string;
    licenseNumber: string;
  }> = [];

  for (const doc of doctorsData) {
    const user = await prisma.user.upsert({
      where: { email: doc.email },
      update: {},
      create: {
        email: doc.email,
        passwordHash,
        // Seeded accounts are ready to use (Phase 9 email verification).
        isEmailVerified: true,
        passwordHistory: { create: { passwordHash } },
        role: UserRole.DOCTOR,
        profile: {
          create: {
            firstName: doc.firstName,
            lastName: doc.lastName,
            phone: "+919876500000",
          },
        },
        doctor: {
          create: {
            licenseNumber: doc.licenseNumber,
            specialties: doc.specialties,
            experienceYears: doc.experienceYears,
            consultationFee: doc.consultationFee,
            bio: doc.bio,
            isVerified: true,
          },
        },
      },
      include: { doctor: true },
    });

    seededDoctors.push({
      id: user.doctor!.id,
      userId: user.id,
      email: user.email,
      licenseNumber: user.doctor!.licenseNumber,
    });
    console.log(
      `✓ Seeded Doctor: ${doc.firstName} ${doc.lastName} (${doc.email})`,
    );
  }

  // 3. Patients
  const patient1 = await prisma.user.upsert({
    where: { email: "rahul.verma@example.com" },
    update: {},
    create: {
      email: "rahul.verma@example.com",
      passwordHash,
      // Seeded accounts are ready to use (Phase 9 email verification).
      isEmailVerified: true,
      passwordHistory: { create: { passwordHash } },
      role: UserRole.PATIENT,
      profile: {
        create: {
          firstName: "Rahul",
          lastName: "Verma",
          phone: "+919811223344",
          gender: Gender.MALE,
          bloodGroup: BloodGroup.B_POSITIVE,
        },
      },
    },
  });

  const patient2 = await prisma.user.upsert({
    where: { email: "sneha.patel@example.com" },
    update: {},
    create: {
      email: "sneha.patel@example.com",
      passwordHash,
      // Seeded accounts are ready to use (Phase 9 email verification).
      isEmailVerified: true,
      passwordHistory: { create: { passwordHash } },
      role: UserRole.PATIENT,
      profile: {
        create: {
          firstName: "Sneha",
          lastName: "Patel",
          phone: "+919822334455",
          gender: Gender.FEMALE,
          bloodGroup: BloodGroup.O_POSITIVE,
        },
      },
    },
  });
  console.log(`✓ Seeded Patients: ${patient1.email}, ${patient2.email}`);

  // 4. Availability slots: 10:00–14:30 local time for the next three days.
  const tz = env.DEFAULT_TIMEZONE;
  for (const doc of seededDoctors) {
    for (let dayOffset = 1; dayOffset <= 3; dayOffset++) {
      const date = localDate(dayOffset, tz);
      for (let slotHour = 10; slotHour <= 14; slotHour += 1) {
        const start = zonedTimeToUtc(date, slotHour * 60, tz);
        const end = new Date(start.getTime() + 30 * 60_000);

        await prisma.availabilitySlot.upsert({
          where: {
            doctorId_startTime_endTime: {
              doctorId: doc.id,
              startTime: start,
              endTime: end,
            },
          },
          update: {},
          create: {
            doctorId: doc.id,
            startTime: start,
            endTime: end,
            status: SlotStatus.AVAILABLE,
          },
        });
      }
    }
  }
  console.log(
    `✓ Seeded 45 future availability slots (${tz}) across all doctors.`,
  );

  // 5. A completed demo consultation with an encrypted, signed prescription.
  // Created once (keyed on its booking reference), all or nothing.
  const existingDemo = await prisma.consultation.findUnique({
    where: { bookingReference: DEMO_BOOKING_REFERENCE },
    select: { id: true },
  });
  if (existingDemo) {
    console.log(
      `✓ Demo consultation ${DEMO_BOOKING_REFERENCE} already present`,
    );
  } else {
    await seedDemoConsultation(seededDoctors[0]!, patient1.id);
  }
  console.log("\nDatabase seeding completed successfully!");
}

async function seedDemoConsultation(
  demoDoctor: { id: string; licenseNumber: string; userId: string },
  patientId: string,
) {
  const profile = await prisma.profile.findUniqueOrThrow({
    where: { userId: demoDoctor.userId },
  });
  const demoSlotStart = new Date(Date.now() - 3600000);
  const demoSlotEnd = new Date(Date.now() - 1800000);

  await prisma.$transaction(async (tx) => {
    const bookedSlot = await tx.availabilitySlot.create({
      data: {
        doctorId: demoDoctor.id,
        startTime: demoSlotStart,
        endTime: demoSlotEnd,
        status: SlotStatus.BOOKED,
      },
    });

    const demoConsultationId = randomUUID();
    const demoConsultation = await tx.consultation.create({
      data: {
        id: demoConsultationId,
        bookingReference: DEMO_BOOKING_REFERENCE,
        patientId,
        doctorId: demoDoctor.id,
        slotId: bookedSlot.id,
        activeSlotId: bookedSlot.id,
        status: ConsultationStatus.COMPLETED,
        scheduledStartTime: demoSlotStart,
        scheduledEndTime: demoSlotEnd,
        actualStartTime: demoSlotStart,
        actualEndTime: demoSlotEnd,
        meetingLink: `${env.APP_PUBLIC_URL}/consultations/${demoConsultationId}`,
        // Encrypted at rest (QA-39).
        notes: encryptData(
          "Digestive sluggishness after meals for three weeks.",
          env.DATA_ENCRYPTION_KEY,
        ),
        clinicalNotes: encryptData(
          "Initial consultation completed. Patient presented with digestive sluggishness.",
          env.DATA_ENCRYPTION_KEY,
        ),
        clinicalNotesUpdatedAt: demoSlotEnd,
      },
    });

    await tx.payment.create({
      data: {
        consultationId: demoConsultation.id,
        amount: 750.0,
        currency: "INR",
        status: PaymentStatus.SUCCESS,
        transactionId: "txn_demo_789456123",
        paidAt: demoSlotStart,
        idempotencyKey: `idem_seed_${demoConsultation.id}`,
      },
    });

    // Create Encrypted Prescription
    const rawDiagnosis =
      "Agni Mandya (Sluggish Digestive Fire) with secondary Pitta aggravation";
    const medicationsList = [
      {
        name: "Amrutam Kuntal Care Herbal Malt",
        dosage: "1 tablespoon",
        frequency: "Twice daily with lukewarm water",
        durationDays: 30,
        instructions: "Consume 15 minutes before breakfast and dinner",
      },
      {
        name: "Triphala Guggulu",
        dosage: "2 tablets",
        frequency: "Once before bed",
        durationDays: 21,
        instructions: "Take with warm water",
      },
    ];
    const advice =
      "Drink 2.5L lukewarm water daily. Avoid deep-fried, sour, and excessively spicy foods.";

    const encryptedDiagnosis = encryptData(
      rawDiagnosis,
      env.DATA_ENCRYPTION_KEY,
    );
    const encryptedMeds = encryptData(
      JSON.stringify(medicationsList),
      env.DATA_ENCRYPTION_KEY,
    );
    const encryptedAdvice = encryptData(advice, env.DATA_ENCRYPTION_KEY);
    // Signature v2 (QA-37): canonical payload, dedicated signing key.
    const { signature, signatureVersion } = signPrescription(
      {
        doctorId: demoDoctor.id,
        licenseNumber: demoDoctor.licenseNumber,
        consultationId: demoConsultation.id,
        patientId,
        diagnosis: rawDiagnosis,
        medications: medicationsList,
        advice,
        version: 1,
      },
      env.PRESCRIPTION_SIGNING_KEY,
    );

    await tx.prescription.create({
      data: {
        consultationId: demoConsultation.id,
        doctorId: demoDoctor.id,
        patientId,
        diagnosis: encryptedDiagnosis,
        medications: encryptedMeds,
        advice: encryptedAdvice,
        digitalSignature: signature,
        signatureVersion,
        version: 1,
        doctorName: `${profile.firstName} ${profile.lastName}`,
        licenseNumber: demoDoctor.licenseNumber,
        isImmutable: true,
      },
    });

    // The patient's review (Phase 13). A rating comes only from reviews, so
    // this one review is the doctor's whole rating.
    await tx.review.create({
      data: {
        consultationId: demoConsultation.id,
        doctorId: demoDoctor.id,
        patientId,
        rating: 5,
        comment: "Clear advice and a diet plan that was easy to follow.",
      },
    });
    await tx.doctor.update({
      where: { id: demoDoctor.id },
      data: { rating: 5, totalReviews: 1 },
    });

    console.log(
      `✓ Seeded Demo Consultation, Encrypted Prescription and Review (${demoConsultation.bookingReference})`,
    );
  });
}

main()
  .catch((e) => {
    console.error("Seeding error:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
