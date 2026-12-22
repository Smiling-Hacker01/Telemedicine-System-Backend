/**
 * Weekly schedule templates (Phase 10).
 *
 * A template says "every Monday 09:00-13:00 in Asia/Kolkata, 30-minute slots
 * with 5 minutes between". Creating or changing one applies it at once, and
 * the worker applies every template daily, so there are always about two
 * weeks of open slots.
 *
 * `sync` is the one place that turns a template into slots. It is
 * declarative: it compares the slots the template has with the ones it should
 * have, so running it twice changes nothing. Rules:
 * - a booked slot is never touched; if it no longer fits the template it is
 *   marked `closeOnRelease`, so it isn't re-opened when the booking ends;
 * - a slot the doctor cancelled by hand after making the template stays
 *   cancelled (a day off), while one withdrawn by an earlier template change
 *   may come back;
 * - a window that overlaps any other slot is skipped.
 */
import {
  AuditOutcome,
  Prisma,
  SlotStatus,
  UserRole,
  type ScheduleTemplate,
} from "@prisma/client";
import { prisma } from "../../config/database.js";
import { logger } from "../../config/logger.js";
import {
  TX_LIMITS,
  withTransactionRetry,
} from "../../shared/db/transaction-retry.js";
import {
  ConflictError,
  DoctorProfileRequiredError,
  NotFoundError,
  ValidationError,
} from "../../shared/errors/app-error.js";
import type { RequestMeta } from "../../shared/http/request-meta.js";
import { auditService } from "../../shared/security/audit.service.js";
import { systemClock, type Clock } from "../../shared/time/clock.js";
import { addDays, zonedDate } from "../../shared/utils/timezone.js";
import { invalidateSearchCache } from "../search/search-cache.js";
import {
  availabilityRepository,
  AvailabilityRepository,
} from "./availability.repository.js";
import {
  parseMinutes,
  templatesOverlap,
  templateWindows,
  type TemplateSchedule,
} from "./slot-windows.js";
import type { TemplateSync } from "./templates.dto.js";
import type {
  CreateTemplateInput,
  UpdateTemplateInput,
} from "./templates.schemas.js";

type Tx = Prisma.TransactionClient;

/** Bounds what one doctor can make the daily job do. */
export const MAX_TEMPLATES_PER_DOCTOR = 50;

const SYNC_TX = { ...TX_LIMITS, timeout: 15_000 };

const emptySync = (): TemplateSync => ({
  created: 0,
  reactivated: 0,
  kept: 0,
  skipped: 0,
  withdrawn: 0,
});

const changesSlots = (s: TemplateSync) =>
  s.created + s.reactivated + s.withdrawn > 0;

const toDate = (d: string) => new Date(`${d}T00:00:00.000Z`);

export interface GenerationResult {
  doctors: number;
  failed: number;
  created: number;
  reactivated: number;
  withdrawn: number;
}

export class ScheduleTemplatesService {
  constructor(
    private repo: AvailabilityRepository = availabilityRepository,
    private clock: Clock = systemClock,
  ) {}

  private async doctorIdFor(userId: string): Promise<string> {
    const doctor = await prisma.doctor.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!doctor) throw new DoctorProfileRequiredError();
    return doctor.id;
  }

  /** The rules that span fields; `s` holds the values about to be stored. */
  private check(s: TemplateSchedule): void {
    if (s.endMinute <= s.startMinute) {
      throw new ValidationError("endTime must be after startTime");
    }
    if (s.startMinute + s.slotDurationMinutes > s.endMinute) {
      throw new ValidationError(
        "Not even one slot fits between startTime and endTime",
      );
    }
    if (s.effectiveTo && s.effectiveTo < s.effectiveFrom) {
      throw new ValidationError("effectiveTo must not be before effectiveFrom");
    }
  }

  private refuseOverlap(s: TemplateSchedule, others: ScheduleTemplate[]) {
    const clash = others.find((o) => templatesOverlap(s, o));
    if (clash) {
      throw new ConflictError(
        "This overlaps another of your templates for the same weekday",
        { templateId: clash.id },
      );
    }
  }

  async list(userId: string): Promise<ScheduleTemplate[]> {
    const doctorId = await this.doctorIdFor(userId);
    return prisma.scheduleTemplate.findMany({
      where: { doctorId },
      // Enum order is Monday first.
      orderBy: [{ weekday: "asc" }, { startMinute: "asc" }, { id: "asc" }],
    });
  }

  async create(
    userId: string,
    input: CreateTemplateInput,
    meta: RequestMeta = {},
  ): Promise<{ template: ScheduleTemplate; slots: TemplateSync }> {
    const doctorId = await this.doctorIdFor(userId);
    const now = this.clock.now();
    const data = {
      weekday: input.weekday,
      startMinute: parseMinutes(input.startTime),
      endMinute: parseMinutes(input.endTime),
      slotDurationMinutes: input.slotDurationMinutes,
      bufferMinutes: input.bufferMinutes,
      timezone: input.timezone,
      effectiveFrom: toDate(
        input.effectiveFrom ?? zonedDate(now, input.timezone),
      ),
      effectiveTo: input.effectiveTo ? toDate(input.effectiveTo) : null,
    };
    this.check(data);

    const result = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await this.repo.lockDoctorSchedule(tx, doctorId);
        const others = await tx.scheduleTemplate.findMany({
          where: { doctorId },
        });
        if (others.length >= MAX_TEMPLATES_PER_DOCTOR) {
          throw new ConflictError(
            `You can have at most ${MAX_TEMPLATES_PER_DOCTOR} schedule templates`,
          );
        }
        this.refuseOverlap(data, others);
        const template = await tx.scheduleTemplate.create({
          data: { ...data, doctorId, createdAt: now },
        });
        return { template, slots: await this.sync(tx, template, now) };
      }, SYNC_TX),
    );

    await this.finish(userId, "SCHEDULE_TEMPLATE_CREATED", result, meta);
    return result;
  }

  async update(
    userId: string,
    templateId: string,
    input: UpdateTemplateInput,
    meta: RequestMeta = {},
  ): Promise<{ template: ScheduleTemplate; slots: TemplateSync }> {
    const doctorId = await this.doctorIdFor(userId);
    const now = this.clock.now();

    const result = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await this.repo.lockDoctorSchedule(tx, doctorId);
        const mine = await tx.scheduleTemplate.findMany({
          where: { doctorId },
        });
        // Another doctor's template looks like one that does not exist.
        const current = mine.find((t) => t.id === templateId);
        if (!current) throw new NotFoundError("Schedule template", templateId);

        const data = {
          weekday: input.weekday ?? current.weekday,
          startMinute: input.startTime
            ? parseMinutes(input.startTime)
            : current.startMinute,
          endMinute: input.endTime
            ? parseMinutes(input.endTime)
            : current.endMinute,
          slotDurationMinutes:
            input.slotDurationMinutes ?? current.slotDurationMinutes,
          bufferMinutes: input.bufferMinutes ?? current.bufferMinutes,
          timezone: input.timezone ?? current.timezone,
          effectiveFrom: input.effectiveFrom
            ? toDate(input.effectiveFrom)
            : current.effectiveFrom,
          effectiveTo:
            input.effectiveTo === undefined
              ? current.effectiveTo
              : input.effectiveTo === null
                ? null
                : toDate(input.effectiveTo),
        };
        this.check(data);
        this.refuseOverlap(
          data,
          mine.filter((t) => t.id !== templateId),
        );
        const template = await tx.scheduleTemplate.update({
          where: { id: templateId },
          data,
        });
        return { template, slots: await this.sync(tx, template, now) };
      }, SYNC_TX),
    );

    await this.finish(userId, "SCHEDULE_TEMPLATE_UPDATED", result, meta, {
      changedFields: Object.keys(input),
    });
    return result;
  }

  /** Removes a template and its open slots. Booked slots stay booked. */
  async remove(
    userId: string,
    templateId: string,
    meta: RequestMeta = {},
  ): Promise<{ template: ScheduleTemplate; slots: TemplateSync }> {
    const doctorId = await this.doctorIdFor(userId);
    const now = this.clock.now();

    const result = await withTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await this.repo.lockDoctorSchedule(tx, doctorId);
        const template = await tx.scheduleTemplate.findFirst({
          where: { id: templateId, doctorId },
        });
        if (!template) throw new NotFoundError("Schedule template", templateId);
        const slots = emptySync();
        slots.withdrawn = await this.withdraw(tx, templateId, new Set(), now);
        await tx.scheduleTemplate.delete({ where: { id: templateId } });
        return { template, slots };
      }, SYNC_TX),
    );

    await this.finish(userId, "SCHEDULE_TEMPLATE_DELETED", result, meta);
    return result;
  }

  private async finish(
    userId: string,
    action: string,
    r: { template: ScheduleTemplate; slots: TemplateSync },
    meta: RequestMeta,
    extra: Record<string, unknown> = {},
  ) {
    if (changesSlots(r.slots)) await invalidateSearchCache("template changed");
    await auditService.record({
      actorId: userId,
      actorRole: UserRole.DOCTOR,
      action,
      resourceType: "ScheduleTemplate",
      resourceId: r.template.id,
      outcome: AuditOutcome.SUCCESS,
      ...meta,
      metadata: { doctorId: r.template.doctorId, ...r.slots, ...extra },
    });
  }

  /**
   * Closes the template's future open slots that are not in `keep`, and marks
   * its booked ones accordingly. Rows are locked (in id order, like
   * rescheduling), so a booking made at the same moment is either seen here
   * as booked or finds the slot closed.
   */
  private async withdraw(
    tx: Tx,
    templateId: string,
    keep: ReadonlySet<string>,
    now: Date,
  ): Promise<number> {
    const slots = await tx.$queryRaw<
      Array<{
        id: string;
        startTime: Date;
        endTime: Date;
        status: SlotStatus;
        closeOnRelease: boolean;
      }>
    >`
      SELECT id, "startTime", "endTime", status::text, "closeOnRelease"
      FROM availability_slots
      WHERE "templateId" = ${templateId}::uuid
        AND "startTime" > ${now}::timestamptz
        AND status <> 'CANCELLED'
      ORDER BY id
      FOR UPDATE`;
    const close: string[] = [];
    const markClose: string[] = [];
    const unmark: string[] = [];
    for (const s of slots) {
      const fits = keep.has(windowKey(s));
      if (s.status === SlotStatus.AVAILABLE) {
        if (!fits) close.push(s.id);
      } else if (s.closeOnRelease === fits) {
        (fits ? unmark : markClose).push(s.id);
      }
    }
    if (close.length > 0) {
      await tx.availabilitySlot.updateMany({
        where: { id: { in: close } },
        // No cancelledAt: the doctor did not cancel these one by one.
        data: { status: SlotStatus.CANCELLED, cancelledAt: null },
      });
    }
    for (const [ids, closeOnRelease] of [
      [markClose, true],
      [unmark, false],
    ] as const) {
      if (ids.length > 0) {
        await tx.availabilitySlot.updateMany({
          where: { id: { in: ids } },
          data: { closeOnRelease },
        });
      }
    }
    return close.length;
  }

  /** Makes the doctor's slots match the template. Needs the schedule lock. */
  async sync(tx: Tx, t: ScheduleTemplate, now: Date): Promise<TemplateSync> {
    const windows = templateWindows(t, now);
    const result = emptySync();
    result.withdrawn = await this.withdraw(
      tx,
      t.id,
      new Set(windows.map(windowKey)),
      now,
    );
    if (windows.length === 0) return result;

    // One read for the whole range instead of three queries per window.
    const nearby = await tx.availabilitySlot.findMany({
      where: {
        doctorId: t.doctorId,
        startTime: { lt: windows.at(-1)!.endTime },
        endTime: { gt: windows[0]!.startTime },
      },
      select: {
        id: true,
        templateId: true,
        startTime: true,
        endTime: true,
        status: true,
        cancelledAt: true,
      },
    });
    const create: Prisma.AvailabilitySlotCreateManyInput[] = [];
    const reopen: string[] = [];
    for (const w of windows) {
      const touching = nearby.filter(
        (s) => s.startTime < w.endTime && s.endTime > w.startTime,
      );
      const exact = touching.find((s) => windowKey(s) === windowKey(w));
      if (touching.some((s) => s.status !== SlotStatus.CANCELLED)) {
        const own =
          exact?.status !== SlotStatus.CANCELLED && exact?.templateId === t.id;
        result[own ? "kept" : "skipped"]++;
      } else if (
        touching.some((s) => s.cancelledAt && s.cancelledAt >= t.createdAt)
      ) {
        result.skipped++; // the doctor took this time off
      } else if (exact) {
        reopen.push(exact.id);
      } else {
        create.push({ doctorId: t.doctorId, templateId: t.id, ...w });
      }
    }
    if (reopen.length > 0) {
      await tx.availabilitySlot.updateMany({
        where: { id: { in: reopen } },
        data: {
          status: SlotStatus.AVAILABLE,
          templateId: t.id,
          heldUntil: null,
          cancelledAt: null,
          closeOnRelease: false,
        },
      });
      result.reactivated = reopen.length;
    }
    if (create.length > 0) {
      await tx.availabilitySlot.createMany({ data: create });
      result.created = create.length;
    }
    return result;
  }

  /**
   * The daily job: applies every current template of every active doctor.
   * Each doctor is one short transaction under their schedule lock, so it can
   * run next to the API and next to another worker. One doctor's failure does
   * not stop the others; the job fails at the end so it is noticed.
   */
  async generateAll(
    opts: { batchSize?: number; onlyDoctorIds?: string[] } = {},
  ): Promise<GenerationResult> {
    const now = this.clock.now();
    const batchSize = opts.batchSize ?? 100;
    const total: GenerationResult = {
      doctors: 0,
      failed: 0,
      created: 0,
      reactivated: 0,
      withdrawn: 0,
    };
    // A day of slack: "today" depends on each template's zone.
    const yesterday = toDate(addDays(zonedDate(now, "UTC"), -1));
    const current: Prisma.ScheduleTemplateWhereInput = {
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: yesterday } }],
    };

    let after: string | undefined;
    for (;;) {
      const doctors = await prisma.doctor.findMany({
        where: {
          id: { gt: after, in: opts.onlyDoctorIds },
          user: { isActive: true },
          scheduleTemplates: { some: current },
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: batchSize,
      });
      for (const { id: doctorId } of doctors) {
        try {
          const done = await withTransactionRetry(() =>
            prisma.$transaction(async (tx) => {
              await this.repo.lockDoctorSchedule(tx, doctorId);
              const templates = await tx.scheduleTemplate.findMany({
                where: { doctorId, ...current },
                orderBy: { createdAt: "asc" },
              });
              const syncs: TemplateSync[] = [];
              for (const t of templates)
                syncs.push(await this.sync(tx, t, now));
              return syncs;
            }, SYNC_TX),
          );
          for (const s of done) {
            total.created += s.created;
            total.reactivated += s.reactivated;
            total.withdrawn += s.withdrawn;
          }
          total.doctors++;
        } catch (err) {
          total.failed++;
          logger.error({ err, doctorId }, "Could not generate slots");
        }
      }
      if (doctors.length < batchSize) break;
      after = doctors.at(-1)!.id;
    }

    if (total.created + total.reactivated + total.withdrawn > 0) {
      await invalidateSearchCache("slots generated");
    }
    logger.info(total, "Schedule template run");
    if (total.failed > 0) {
      throw new Error(
        `Slot generation failed for ${total.failed} doctor(s); see the log`,
      );
    }
    return total;
  }
}

function windowKey(w: { startTime: Date; endTime: Date }): string {
  return `${w.startTime.getTime()}-${w.endTime.getTime()}`;
}

export const scheduleTemplatesService = new ScheduleTemplatesService();
