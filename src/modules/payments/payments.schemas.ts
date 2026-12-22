import { z } from "zod";
import { DisputeStatus, PaymentStatus } from "@prisma/client";
import {
  isoDateTime,
  money,
  pagination,
  text,
  uuid,
} from "../../shared/validation/schemas.js";

export const initiatePaymentSchema = z.object({
  consultationId: uuid("consultationId"),
});

export const sandboxCompleteSchema = z.object({
  outcome: z.enum(["success", "failure", "refund", "refund_failure"]),
  failureReason: z.string().trim().min(1).max(500).optional(),
});

export const myPaymentsQuerySchema = z.object({
  ...pagination(50, 20),
  status: z.nativeEnum(PaymentStatus).optional(),
});

export const adminPaymentsQuerySchema = z
  .object({
    ...pagination(100, 20),
    status: z.nativeEnum(PaymentStatus).optional(),
    patientId: uuid("patientId").optional(),
    doctorId: uuid("doctorId").optional(),
    from: isoDateTime("from").optional(),
    to: isoDateTime("to").optional(),
  })
  .refine((q) => !q.from || !q.to || new Date(q.from) <= new Date(q.to), {
    path: ["to"],
    message: "from must not be after to",
  });

export const refundRequestSchema = z
  .object({
    /** Leave out to refund everything that is left. */
    amount: money().optional(),
    reason: text(10, 500),
  })
  .strict();

export const recordDisputeSchema = z
  .object({
    amount: money(),
    reason: text(3, 500),
    respondBy: isoDateTime("respondBy").optional(),
  })
  .strict();

export const updateDisputeSchema = z
  .object({
    status: z.nativeEnum(DisputeStatus).optional(),
    note: text(1, 1000).optional(),
  })
  .strict()
  .refine((b) => b.status !== undefined || b.note !== undefined, {
    message: "Send a status, a note or both",
  });

export const disputesQuerySchema = z.object({
  ...pagination(100, 20),
  status: z.nativeEnum(DisputeStatus).optional(),
  paymentId: uuid("paymentId").optional(),
});

export const recordPayoutSchema = z
  .object({
    doctorId: uuid("doctorId"),
    /** What was transferred: must equal what the doctor is owed. */
    amount: money(),
    reference: text(4, 100),
  })
  .strict();

export const payoutsQuerySchema = z.object({
  ...pagination(100, 20),
  doctorId: uuid("doctorId").optional(),
});

export const earningsQuerySchema = z.object({
  ...pagination(100, 20),
  status: z.enum(["PENDING", "SETTLED"]).optional(),
});

export type InitiatePaymentInput = z.infer<typeof initiatePaymentSchema>;
export type SandboxCompleteInput = z.infer<typeof sandboxCompleteSchema>;
