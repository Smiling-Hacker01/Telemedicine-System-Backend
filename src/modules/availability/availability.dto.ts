import { z } from "zod";
import { SlotStatus } from "@prisma/client";
import { dateTime } from "../../shared/http/response-schemas.js";

/** A slot as anyone may see it (the public list shows verified doctors only). */
export const slotSchema = z.object({
  id: z.string(),
  doctorId: z.string(),
  startTime: dateTime,
  endTime: dateTime,
  status: z.nativeEnum(SlotStatus),
});
