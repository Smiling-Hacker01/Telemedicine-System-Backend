import { z } from "zod";
import {
  MONEY_MAX,
  isoDate,
  pagination,
  text,
  timeZone,
} from "../../shared/validation/schemas.js";

const fee = z.coerce.number().min(0).max(MONEY_MAX);

export const searchDoctorsSchema = z
  .object({
    query: text(1, 100).optional(),
    specialty: text(1, 100).optional(),
    minFee: fee.optional(),
    maxFee: fee.optional(),
    minRating: z.coerce.number().min(0).max(5).optional(),
    minExperience: z.coerce.number().int().min(0).max(70).optional(),
    availableDate: isoDate("availableDate").optional(),
    /** Time zone of `availableDate` (QA-32). */
    tz: timeZone("tz"),
    ...pagination(50, 20),
    sortBy: z
      .enum(["fee_asc", "fee_desc", "rating_desc", "experience_desc"])
      .default("rating_desc"),
  })
  .refine(
    (q) =>
      q.minFee === undefined || q.maxFee === undefined || q.minFee <= q.maxFee,
    { message: "minFee must not exceed maxFee", path: ["maxFee"] },
  );

export type SearchDoctorsInput = z.infer<typeof searchDoctorsSchema>;
