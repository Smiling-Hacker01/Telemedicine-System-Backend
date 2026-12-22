/**
 * Turning working hours into slot windows: pure functions shared by bulk
 * creation and weekly templates (Phase 10).
 */
import { Weekday } from "@prisma/client";
import {
  addDays,
  zonedDate,
  zonedTimeToUtc,
} from "../../shared/utils/timezone.js";
import type { SlotWindow } from "./availability.repository.js";

/** How many local days ahead templates are turned into slots, today included. */
export const TEMPLATE_HORIZON_DAYS = 14;

export interface WorkingHours {
  /** Minutes after local midnight; `endMinute` may be 1440. */
  startMinute: number;
  endMinute: number;
  slotDurationMinutes: number;
  bufferMinutes: number;
  timezone: string;
}

export interface TemplateSchedule extends WorkingHours {
  weekday: Weekday;
  /** `@db.Date` columns: midnight UTC of the calendar date. */
  effectiveFrom: Date;
  effectiveTo: Date | null;
}

/**
 * The future windows of one local day, in order. Working hours are
 * wall-clock times in `timezone` (QA-31): the day starts at the local start
 * and ends at the local end, and slots are laid out in real elapsed time
 * between those instants. On a DST change day the working day may be an hour
 * longer or shorter, but no slot is duplicated, skipped or overlapping.
 */
export function windowsOn(
  date: string,
  hours: WorkingHours,
  now: Date,
): SlotWindow[] {
  const windows: SlotWindow[] = [];
  const dayStart = zonedTimeToUtc(
    date,
    hours.startMinute,
    hours.timezone,
  ).getTime();
  const dayEnd = zonedTimeToUtc(
    date,
    hours.endMinute,
    hours.timezone,
  ).getTime();
  const duration = hours.slotDurationMinutes * 60_000;
  const step = duration + hours.bufferMinutes * 60_000;
  for (let t = dayStart; t + duration <= dayEnd; t += step) {
    if (t <= now.getTime()) continue;
    windows.push({ startTime: new Date(t), endTime: new Date(t + duration) });
  }
  return windows;
}

const WEEKDAYS: readonly Weekday[] = [
  Weekday.SUNDAY,
  Weekday.MONDAY,
  Weekday.TUESDAY,
  Weekday.WEDNESDAY,
  Weekday.THURSDAY,
  Weekday.FRIDAY,
  Weekday.SATURDAY,
];

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[new Date(`${date}T00:00:00.000Z`).getUTCDay()]!;
}

const dateOnly = (d: Date) => d.toISOString().slice(0, 10);

/** Every future window a template describes within the horizon, in order. */
export function templateWindows(
  t: TemplateSchedule,
  now: Date,
  horizonDays = TEMPLATE_HORIZON_DAYS,
): SlotWindow[] {
  const today = zonedDate(now, t.timezone);
  const from = dateOnly(t.effectiveFrom);
  const to = t.effectiveTo && dateOnly(t.effectiveTo);
  const windows: SlotWindow[] = [];
  for (let i = 0; i < horizonDays; i++) {
    const date = addDays(today, i);
    if (weekdayOf(date) !== t.weekday) continue;
    if (date < from || (to && date > to)) continue;
    windows.push(...windowsOn(date, t, now));
  }
  return windows;
}

/**
 * True when two templates would claim the same local time: the same weekday
 * and zone, intersecting hours and intersecting effective dates. (Templates
 * in different zones are not compared; generation skips whatever overlaps.)
 */
export function templatesOverlap(
  a: TemplateSchedule,
  b: TemplateSchedule,
): boolean {
  return (
    a.weekday === b.weekday &&
    a.timezone === b.timezone &&
    a.startMinute < b.endMinute &&
    b.startMinute < a.endMinute &&
    (a.effectiveTo === null || b.effectiveFrom <= a.effectiveTo) &&
    (b.effectiveTo === null || a.effectiveFrom <= b.effectiveTo)
  );
}

/** Minutes after midnight as `HH:MM` (1440 is `24:00`). */
export function formatMinutes(minutes: number): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}

/** `HH:MM` as minutes after midnight. The format is checked by the schema. */
export function parseMinutes(value: string): number {
  const [h, m] = value.split(":").map(Number) as [number, number];
  return h * 60 + m;
}
