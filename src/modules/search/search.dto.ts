import { z } from "zod";
import { publicDoctorSchema } from "../doctors/doctors.dto.js";

/** ISO strings: results are cached as JSON. */
export const nextAvailableSlotSchema = z.object({
  id: z.string(),
  startTime: z.iso.datetime(),
  endTime: z.iso.datetime(),
});

/** A doctor in the search results: the public card and their next open slot. */
export const doctorSearchCardSchema = publicDoctorSchema.extend({
  nextAvailableSlot: nextAvailableSlotSchema.nullable(),
});

export type NextAvailableSlot = z.output<typeof nextAvailableSlotSchema>;
export type DoctorSearchCard = z.output<typeof doctorSearchCardSchema>;
