/**
 * Named schemas for the OpenAPI document (QA-44).
 *
 * Each schema here is published under `components.schemas.<Name>`, and every
 * structurally identical schema inside a route's request or response is
 * replaced with a `$ref` to it, so clients can generate one type per DTO.
 * Add a DTO here when it is shared by more than one route or audience.
 */
import type { ZodTypeAny } from "zod";
import { paginationMeta } from "../shared/http/response-schemas.js";
import {
  adminDoctorSchema,
  ownDoctorSchema,
  publicDoctorSchema,
} from "../modules/doctors/doctors.dto.js";
import {
  consultationSchema,
  consultationSummarySchema,
  patientSummarySchema,
  paymentSummarySchema,
} from "../modules/consultations/consultations.dto.js";
import { slotSchema } from "../modules/availability/availability.dto.js";
import {
  consultationPaymentSchema,
  initiatedPaymentSchema,
  paymentViewSchema,
  webhookAckSchema,
} from "../modules/payments/payments.dto.js";
import { prescriptionSchema } from "../modules/prescriptions/prescriptions.dto.js";
import { auditLogSchema, dashboardSchema } from "../modules/admin/admin.dto.js";
import {
  downloadLinkSchema,
  fileSchema,
  presignedUploadSchema,
} from "../modules/files/files.dto.js";
import {
  meSchema,
  sessionUserSchema,
  tokensSchema,
} from "../modules/auth/auth.dto.js";

export const apiComponentSchemas: Record<string, ZodTypeAny> = {
  PaginationMeta: paginationMeta,
  PublicDoctor: publicDoctorSchema,
  OwnDoctor: ownDoctorSchema,
  AdminDoctor: adminDoctorSchema,
  Slot: slotSchema,
  PatientSummary: patientSummarySchema,
  PaymentSummary: paymentSummarySchema,
  Consultation: consultationSchema,
  ConsultationSummary: consultationSummarySchema,
  PaymentView: paymentViewSchema,
  InitiatedPayment: initiatedPaymentSchema,
  ConsultationPayment: consultationPaymentSchema,
  WebhookAck: webhookAckSchema,
  Prescription: prescriptionSchema,
  AuditLog: auditLogSchema,
  Dashboard: dashboardSchema,
  SessionUser: sessionUserSchema,
  Tokens: tokensSchema,
  Me: meSchema,
  File: fileSchema,
  PresignedUpload: presignedUploadSchema,
  DownloadLink: downloadLinkSchema,
};
