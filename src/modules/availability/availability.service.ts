import {
  SlotStatus,
  AuditOutcome,
  type AvailabilitySlot,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  availabilityRepository,
  AvailabilityRepository,
  type SlotWindow,
} from "./availability.repository.js";
import {
  doctorsRepository,
  DoctorsRepository,
} from "../doctors/doctors.repository.js";
import { auditService } from "../../shared/security/audit.service.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import {
  ValidationError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
  DoctorProfileRequiredError,
} from "../../shared/errors/app-error.js";
import {
  CreateSlotInput,
  BulkCreateSlotsInput,
  QuerySlotsInput,
} from "./availability.schemas.js";

export interface BulkCreateResult {
  created: number;
  reactivated: number;
  skipped: number;
  slots: AvailabilitySlot[];
}

export class AvailabilityService {
  constructor(
    private repo: AvailabilityRepository = availabilityRepository,
    private docRepo: DoctorsRepository = doctorsRepository,
  ) {}

  private async doctorIdFor(userId: string): Promise<string> {
    const doctor = await this.docRepo.findByUserId(userId);
    if (!doctor) throw new DoctorProfileRequiredError();
    return doctor.id;
  }

  async createSlot(
    userId: string,
    input: CreateSlotInput,
    meta: RequestMeta = {},
  ) {
    const doctorId = await this.doctorIdFor(userId);

    const start = new Date(input.startTime);
    const end = new Date(input.endTime);

    if (start <= new Date()) {
      throw new ValidationError(
        "Slot startTime must be strictly in the future",
      );
    }

    const durationMinutes = (end.getTime() - start.getTime()) / (1000 * 60);
    if (durationMinutes < 15 || durationMinutes > 240) {
      throw new ValidationError(
        "Slot duration must be between 15 minutes and 4 hours",
      );
    }

    const placement = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await this.repo.lockDoctorSchedule(tx, doctorId);
        return this.repo.placeSlot(tx, doctorId, {
          startTime: start,
          endTime: end,
        });
      }, TX_LIMITS),
    );

    if (placement.kind === "overlap") {
      throw new ConflictError(
        "This slot overlaps with an existing availability slot for the doctor",
      );
    }

    await auditService.record({
      actorId: userId,
      actorRole: "DOCTOR",
      action:
        placement.kind === "reactivated"
          ? "AVAILABILITY_SLOT_REOPENED"
          : "AVAILABILITY_SLOT_CREATED",
      resourceType: "AvailabilitySlot",
      resourceId: placement.slot.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: {
        doctorId,
        startTime: start.toISOString(),
        endTime: end.toISOString(),
      },
    });

    return placement.slot;
  }

  /** The future windows a bulk request describes, in order. */
  static bulkWindows(
    input: BulkCreateSlotsInput,
    now = new Date(),
  ): SlotWindow[] {
    const windows: SlotWindow[] = [];
    const baseDate = new Date(`${input.date}T00:00:00.000Z`);
    const endMinutes = input.endHour * 60;
    for (
      let m = input.startHour * 60;
      m + input.slotDurationMinutes <= endMinutes;
      m += input.slotDurationMinutes + input.bufferMinutes
    ) {
      const startTime = new Date(baseDate.getTime() + m * 60_000);
      if (startTime <= now) continue;
      windows.push({
        startTime,
        endTime: new Date(
          startTime.getTime() + input.slotDurationMinutes * 60_000,
        ),
      });
    }
    return windows;
  }

  async bulkCreateSlots(
    userId: string,
    input: BulkCreateSlotsInput,
    meta: RequestMeta = {},
  ): Promise<BulkCreateResult> {
    const doctorId = await this.doctorIdFor(userId);
    const windows = AvailabilityService.bulkWindows(input);
    if (windows.length === 0) {
      throw new ValidationError(
        "No future slots fit the given date, hours and duration",
      );
    }

    const result = await withTransactionRetry(() =>
      prisma.$transaction(
        async (tx) => {
          await this.repo.lockDoctorSchedule(tx, doctorId);
          const out: BulkCreateResult = {
            created: 0,
            reactivated: 0,
            skipped: 0,
            slots: [],
          };
          for (const w of windows) {
            const p = await this.repo.placeSlot(tx, doctorId, w);
            if (p.kind === "overlap") {
              out.skipped++;
            } else {
              out[p.kind]++;
              out.slots.push(p.slot);
            }
          }
          return out;
        },
        { ...TX_LIMITS, timeout: 15_000 },
      ),
    );

    if (result.slots.length === 0) {
      throw new ConflictError(
        "Every generated slot overlaps your existing schedule",
      );
    }

    await auditService.record({
      actorId: userId,
      actorRole: "DOCTOR",
      action: "AVAILABILITY_SLOTS_BULK_CREATED",
      resourceType: "AvailabilitySlot",
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: {
        doctorId,
        date: input.date,
        created: result.created,
        reactivated: result.reactivated,
        skipped: result.skipped,
      },
    });

    return result;
  }

  async getSlots(filters: QuerySlotsInput) {
    return this.repo.findSlots({
      doctorId: filters.doctorId,
      startDate: filters.startDate ? new Date(filters.startDate) : undefined,
      endDate: filters.endDate ? new Date(filters.endDate) : undefined,
      status: filters.status,
    });
  }

  /**
   * Withdraws an open slot. Runs under the slot row lock, so it cannot race a
   * booking of the same slot (QA-25). Cancelling an already cancelled slot is
   * a no-op.
   */
  async cancelSlot(userId: string, slotId: string, meta: RequestMeta = {}) {
    const doctorId = await this.doctorIdFor(userId);

    const { slot, changed } = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        const current = await this.repo.lockById(tx, slotId);
        if (!current) throw new NotFoundError("AvailabilitySlot", slotId);
        if (current.doctorId !== doctorId) {
          throw new ForbiddenError(
            "You can only cancel your own availability slots",
          );
        }
        if (current.status === SlotStatus.CANCELLED) {
          return { slot: current, changed: false };
        }
        if (
          current.status === SlotStatus.BOOKED ||
          current.status === SlotStatus.HELD ||
          (await this.repo.hasActiveBooking(tx, slotId))
        ) {
          throw new ConflictError(
            "This slot is booked or being booked. Cancel the consultation instead.",
          );
        }
        const updated = await tx.availabilitySlot.update({
          where: { id: slotId },
          data: { status: SlotStatus.CANCELLED, heldUntil: null },
        });
        return { slot: updated, changed: true };
      }, TX_LIMITS),
    );

    if (changed) {
      await auditService.record({
        actorId: userId,
        actorRole: "DOCTOR",
        action: "AVAILABILITY_SLOT_CANCELLED",
        resourceType: "AvailabilitySlot",
        resourceId: slotId,
        outcome: AuditOutcome.SUCCESS,
        ...meta,
        metadata: { doctorId },
      });
    }

    return slot;
  }
}

export const availabilityService = new AvailabilityService();
