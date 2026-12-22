import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { prescriptionsController } from "./prescriptions.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { z } from "zod";
import {
  consultationIdParams,
  idParams,
} from "../../shared/validation/schemas.js";
import { paginated, success } from "../../shared/http/response-schemas.js";
import {
  prescriptionEntrySchema,
  prescriptionSchema,
  prescriptionVerificationSchema,
} from "./prescriptions.dto.js";
import {
  amendPrescriptionSchema,
  createPrescriptionSchema,
  myPrescriptionsQuerySchema,
  verifyPrescriptionParams,
  type AmendPrescriptionInput,
  type CreatePrescriptionInput,
} from "./prescriptions.schemas.js";

const tags = ["Prescriptions"];
/** Enough for a busy pharmacy, too few to try out codes. */
const VERIFY_LIMIT_PER_MINUTE = 30;
const prescriptionResponse = success(
  z.object({ prescription: prescriptionSchema }),
);

export async function prescriptionsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Doctor creates prescription
  app.post<{ Body: CreatePrescriptionInput }>(
    "/",
    {
      schema: {
        tags,
        body: createPrescriptionSchema,
        response: { 201: prescriptionResponse },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.DOCTOR])],
    },
    prescriptionsController.createPrescription,
  );

  // The issuing doctor replaces it with a corrected version (D12)
  app.post<{ Params: { id: string }; Body: AmendPrescriptionInput }>(
    "/:id/amendments",
    {
      schema: {
        tags,
        params: idParams,
        body: amendPrescriptionSchema,
        response: { 201: prescriptionResponse },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.DOCTOR])],
    },
    prescriptionsController.amend,
  );

  app.get<{ Querystring: { page: number; limit: number } }>(
    "/my",
    {
      schema: {
        tags,
        querystring: myPrescriptionsQuerySchema,
        response: { 200: paginated(prescriptionEntrySchema) },
      },
      preHandler: [authenticateToken, requireRoles([UserRole.PATIENT])],
    },
    prescriptionsController.listMine,
  );

  app.get<{ Params: { id: string } }>(
    "/:id/pdf",
    {
      schema: {
        tags,
        params: idParams,
        response: {
          200: z.any().describe("The prescription as application/pdf"),
        },
      },
      preHandler: [authenticateToken],
    },
    prescriptionsController.getPdf,
  );

  // Public: where the QR code on a printed prescription leads
  app.get<{ Params: { id: string; signatureDigest: string } }>(
    "/verify/:id/:signatureDigest",
    {
      config: { rateLimit: { max: VERIFY_LIMIT_PER_MINUTE } },
      schema: {
        tags,
        params: verifyPrescriptionParams,
        response: {
          200: success(
            z.object({ verification: prescriptionVerificationSchema }),
          ),
        },
      },
    },
    prescriptionsController.verify,
  );

  // Authenticated user (patient, assigned doctor, admin) reads prescription
  app.get<{ Params: { consultationId: string } }>(
    "/consultation/:consultationId",
    {
      schema: {
        tags,
        params: consultationIdParams,
        response: {
          200: success(
            z.object({
              prescription: prescriptionSchema,
              /** Replaced versions, newest first. */
              history: z.array(prescriptionEntrySchema),
            }),
          ),
        },
      },
      preHandler: [authenticateToken],
    },
    prescriptionsController.getPrescription,
  );
}
