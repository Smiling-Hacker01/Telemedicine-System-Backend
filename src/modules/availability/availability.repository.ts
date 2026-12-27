import { AvailabilitySlot, Prisma, SlotStatus } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { PUBLIC_DOCTOR } from "../doctors/doctors.repository.js";

type Db = Prisma.TransactionClient | typeof prisma;

export interface SlotWindow {
  startTime: Date;
  endTime: Date;
}

export type SlotPlacement =
  | { kind: "created"; slot: AvailabilitySlot }
  | { kind: "reactivated"; slot: AvailabilitySlot }
  | { kind: "overlap" };

export class AvailabilityRepository {
  /**
   * Serialises schedule changes for one doctor until the transaction ends, so
   * the overlap check and the insert cannot interleave (QA-24).
   */
  async lockDoctorSchedule(tx: Prisma.TransactionClient, doctorId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`availability:${doctorId}`}))`;
  }

  async findOverlappingSlot(
    db: Db,
    doctorId: string,
    w: SlotWindow,
  ): Promise<AvailabilitySlot | null> {
    return db.availabilitySlot.findFirst({
      where: {
        doctorId,
        status: { not: SlotStatus.CANCELLED },
        startTime: { lt: w.endTime },
        endTime: { gt: w.startTime },
      },
    });
  }

  /**
   * Places one slot. Call with the doctor's schedule lock held. A cancelled
   * slot with exactly the same times is re-opened instead of inserted, since
   * (doctorId, startTime, endTime) is unique (QA-50).
   */
  async placeSlot(
    tx: Prisma.TransactionClient,
    doctorId: string,
    w: SlotWindow,
  ): Promise<SlotPlacement> {
    if (await this.findOverlappingSlot(tx, doctorId, w)) {
      return { kind: "overlap" };
    }
    const cancelled = await tx.availabilitySlot.findUnique({
      where: {
        doctorId_startTime_endTime: {
          doctorId,
          startTime: w.startTime,
          endTime: w.endTime,
        },
      },
    });
    if (cancelled) {
      const slot = await tx.availabilitySlot.update({
        where: { id: cancelled.id },
        // Opened by hand, so it no longer follows a template (Phase 10).
        data: {
          status: SlotStatus.AVAILABLE,
          heldUntil: null,
          cancelledAt: null,
          closeOnRelease: false,
          templateId: null,
        },
      });
      return { kind: "reactivated", slot };
    }
    const slot = await tx.availabilitySlot.create({
      data: {
        doctorId,
        startTime: w.startTime,
        endTime: w.endTime,
        status: SlotStatus.AVAILABLE,
      },
    });
    return { kind: "created", slot };
  }

  /** Public listing: only slots of public doctors (others cannot be booked). */
  async findSlots(filters: {
    doctorId?: string;
    startDate?: Date;
    endDate?: Date;
    status?: SlotStatus;
    /** Only doctors the public may see (verified, active). Off for a doctor's own list. */
    publicOnly: boolean;
    skip: number;
    take: number;
  }): Promise<{ items: AvailabilitySlot[]; total: number }> {
    const where: Prisma.AvailabilitySlotWhereInput = {
      doctorId: filters.doctorId,
      status: filters.status,
      doctor: filters.publicOnly ? PUBLIC_DOCTOR : undefined,
      startTime: { gte: filters.startDate, lte: filters.endDate },
    };
    const [items, total] = await Promise.all([
      prisma.availabilitySlot.findMany({
        where,
        orderBy: [{ startTime: "asc" }, { id: "asc" }],
        skip: filters.skip,
        take: filters.take,
      }),
      prisma.availabilitySlot.count({ where }),
    ]);
    return { items, total };
  }

  async lockById(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<AvailabilitySlot | null> {
    await tx.$queryRaw`SELECT id FROM availability_slots WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.availabilitySlot.findUnique({ where: { id } });
  }

  async hasActiveBooking(
    tx: Prisma.TransactionClient,
    slotId: string,
  ): Promise<boolean> {
    const c = await tx.consultation.findUnique({
      where: { activeSlotId: slotId },
      select: { id: true },
    });
    return c !== null;
  }
}

export const availabilityRepository = new AvailabilityRepository();
