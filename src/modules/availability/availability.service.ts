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
import { invalidateSearchCache } from "../search/search-cache.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { zonedDayBounds, zonedTimeToUtc } from "../../shared/utils/timezone.js";
import { isDateOnly } from "../../shared/validation/schemas.js";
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
  MAX_UNSCOPED_RANGE_DAYS,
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

    await invalidateSearchCache("slot created");
    return placement.slot;
  }

  /**
   * The future windows a bulk request describes, in order. The working hours
   * are wall-clock times in `input.timezone` (QA-31): the window starts at
   * the local start hour and ends at the local end hour, and slots are laid
   * out in real elapsed time between those instants. On a DST change day the
   * working day is an hour longer or shorter, but no slot is duplicated,
   * skipped or overlapping.
   */
  static bulkWindows(
    input: BulkCreateSlotsInput,
    now = new Date(),
  ): SlotWindow[] {
    const windows: SlotWindow[] = [];
    const dayStart = zonedTimeToUtc(
      input.date,
      input.startHour * 60,
      input.timezone,
    ).getTime();
    const dayEnd = zonedTimeToUtc(
      input.date,
      input.endHour * 60,
      input.timezone,
    ).getTime();
    const duration = input.slotDurationMinutes * 60_000;
    const step = duration + input.bufferMinutes * 60_000;
    for (let t = dayStart; t + duration <= dayEnd; t += step) {
      if (t <= now.getTime()) continue;
      windows.push({
        startTime: new Date(t),
        endTime: new Date(t + duration),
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
        timezone: input.timezone,
        created: result.created,
        reactivated: result.reactivated,
        skipped: result.skipped,
      },
    });

    await invalidateSearchCache("slots created");
    return result;
  }

  /**
   * Lists slots of verified doctors (QA-33). Dates are read in `q.tz`; a
   * missing start means "from now". Without a doctorId the range is bounded
   * to MAX_UNSCOPED_RANGE_DAYS.
   */
  async getSlots(q: QuerySlotsInput, now: Date = new Date()) {
    const from = q.startDate
      ? isDateOnly(q.startDate)
        ? zonedDayBounds(q.startDate, q.tz).start
        : new Date(q.startDate)
      : now;
    const to = q.endDate
      ? isDateOnly(q.endDate)
        ? new Date(zonedDayBounds(q.endDate, q.tz).end.getTime() - 1)
        : new Date(q.endDate)
      : undefined;

    if (to && from > to) {
      throw new ValidationError("startDate must not be after endDate");
    }
    if (
      !q.doctorId &&
      to &&
      to.getTime() - from.getTime() > MAX_UNSCOPED_RANGE_DAYS * 86_400_000
    ) {
      throw new ValidationError(
        `Without a doctorId the date range may span at most ${MAX_UNSCOPED_RANGE_DAYS} days`,
      );
    }

    const { items, total } = await this.repo.findSlots({
      doctorId: q.doctorId,
      startDate: from,
      endDate: to,
      status: q.status,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
    });
    return {
      items,
      meta: {
        page: q.page,
        limit: q.limit,
        total,
        totalPages: Math.ceil(total / q.limit),
      },
    };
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
      await invalidateSearchCache("slot cancelled");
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
