import { z } from "zod";
import { pagination, text, uuid } from "../../shared/validation/schemas.js";

export const auditQuerySchema = z.object({
  ...pagination(100, 50),
  action: text(1, 100).optional(),
  resourceType: text(1, 100).optional(),
  actorId: uuid("actorId").optional(),
});

export type AuditQueryInput = z.infer<typeof auditQuerySchema>;
