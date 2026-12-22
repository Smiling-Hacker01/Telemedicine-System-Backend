/**
 * Named schemas for the OpenAPI document (QA-44).
 *
 * Each schema here is published under `components.schemas.<Name>`, and every
 * route that uses the same schema object (Zod 4 registries match by identity)
 * gets a `$ref` to it, so clients can generate one type per DTO.
 * Add a DTO here when it is shared by more than one route or audience.
 */
import { z, type ZodType } from "zod";
import {
  calendarDate,
  dateTime,
  decimalString,
  paginationMeta,
} from "../shared/http/response-schemas.js";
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
import {
  attachmentSchema,
  intakeSchema,
} from "../modules/consultations/records.routes.js";
import { roomAccessSchema } from "../modules/video/video.routes.js";
import {
  chatTicketSchema,
  messageSchema,
} from "../modules/chat/chat.schemas.js";
import { slotSchema } from "../modules/availability/availability.dto.js";
import { scheduleTemplateSchema } from "../modules/availability/templates.dto.js";
import { doctorSearchCardSchema } from "../modules/search/search.dto.js";
import { specialtySchema } from "../modules/specialties/specialties.service.js";
import {
  adminPaymentRecordSchema,
  adminRefundSchema,
  consultationPaymentSchema,
  disputeSchema,
  doctorBalanceSchema,
  earningsSummarySchema,
  initiatedPaymentSchema,
  invoiceSchema,
  ledgerEntrySchema,
  paymentRecordSchema,
  payoutSchema,
  refundSchema,
  webhookAckSchema,
} from "../modules/payments/payments.dto.js";
import { medicineSchema } from "../modules/medicines/medicines.routes.js";
import {
  prescriptionEntrySchema,
  prescriptionSchema,
  prescriptionVerificationSchema,
} from "../modules/prescriptions/prescriptions.dto.js";
import { auditLogSchema, dashboardSchema } from "../modules/admin/admin.dto.js";
import {
  earningsSeriesSchema,
  revenueSeriesSchema,
} from "../modules/admin/insight.routes.js";
import {
  adminReviewSchema,
  myReviewSchema,
  publicReviewSchema,
} from "../modules/reviews/reviews.dto.js";
import {
  notificationSchema,
  preferencesSchema,
} from "../modules/notifications/notifications.routes.js";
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

export const apiComponentSchemas: Record<string, ZodType> = {
  PaginationMeta: paginationMeta,
  PublicDoctor: publicDoctorSchema,
  OwnDoctor: ownDoctorSchema,
  AdminDoctor: adminDoctorSchema,
  Slot: slotSchema,
  ScheduleTemplate: scheduleTemplateSchema,
  DoctorSearchCard: doctorSearchCardSchema,
  Specialty: specialtySchema,
  PatientSummary: patientSummarySchema,
  PaymentSummary: paymentSummarySchema,
  Consultation: consultationSchema,
  ConsultationSummary: consultationSummarySchema,
  InitiatedPayment: initiatedPaymentSchema,
  ConsultationPayment: consultationPaymentSchema,
  WebhookAck: webhookAckSchema,
  Prescription: prescriptionSchema,
  PrescriptionEntry: prescriptionEntrySchema,
  PrescriptionVerification: prescriptionVerificationSchema,
  Medicine: medicineSchema,
  Refund: refundSchema,
  AdminRefund: adminRefundSchema,
  PaymentRecord: paymentRecordSchema,
  AdminPaymentRecord: adminPaymentRecordSchema,
  Invoice: invoiceSchema,
  Dispute: disputeSchema,
  LedgerEntry: ledgerEntrySchema,
  EarningsSummary: earningsSummarySchema,
  Payout: payoutSchema,
  DoctorBalance: doctorBalanceSchema,
  AuditLog: auditLogSchema,
  Dashboard: dashboardSchema,
  SessionUser: sessionUserSchema,
  Tokens: tokensSchema,
  Me: meSchema,
  File: fileSchema,
  PresignedUpload: presignedUploadSchema,
  DownloadLink: downloadLinkSchema,
  RoomAccess: roomAccessSchema,
  ChatTicket: chatTicketSchema,
  ChatMessage: messageSchema,
  ConsultationAttachment: attachmentSchema,
  ConsultationIntake: intakeSchema,
  PublicReview: publicReviewSchema,
  MyReview: myReviewSchema,
  AdminReview: adminReviewSchema,
  Notification: notificationSchema,
  NotificationPreferences: preferencesSchema,
  RevenueSeries: revenueSeriesSchema,
  EarningsSeries: earningsSeriesSchema,
};

/**
 * How response codecs appear in the document: as the JSON they produce. The
 * transform documents a reply from the handler's side of a codec (a Date or a
 * Decimal), which has no JSON Schema form of its own.
 */
export const zodToJsonConfig = {
  override: (ctx: {
    zodSchema: unknown;
    jsonSchema: Record<string, unknown>;
  }) => {
    const replace = (schema: Record<string, unknown>) => {
      for (const key of Object.keys(ctx.jsonSchema)) {
        if (key !== "nullable") delete ctx.jsonSchema[key];
      }
      Object.assign(ctx.jsonSchema, schema);
    };
    if (ctx.zodSchema === dateTime) {
      replace({ type: "string", format: "date-time" });
    } else if (ctx.zodSchema === calendarDate) {
      replace({ type: "string", format: "date" });
    } else if (ctx.zodSchema === decimalString) {
      replace({ type: "string", pattern: "^-?\\d+\\.\\d{2}$" });
    }
  },
};

/**
 * Drops components nothing refers to. The transform publishes an `...Input`
 * copy of every registered schema; replies only use the output ones.
 */
export function pruneUnusedComponents<T>(document: T): T {
  const doc = document as {
    components?: { schemas?: Record<string, unknown> };
  };
  const schemas = doc.components?.schemas;
  if (!schemas) return document;
  for (;;) {
    const outside = JSON.stringify({
      ...doc,
      components: { ...doc.components, schemas: undefined },
    });
    const unused = Object.keys(schemas).filter((name) => {
      const ref = `"#/components/schemas/${name}"`;
      const count = (text: string) => text.split(ref).length - 1;
      // References from paths, or from other components.
      const fromOthers = Object.entries(schemas)
        .filter(([other]) => other !== name)
        .reduce((n, [, schema]) => n + count(JSON.stringify(schema)), 0);
      return count(outside) + fromOthers === 0;
    });
    if (unused.length === 0) return document;
    for (const name of unused) delete schemas[name];
  }
}

/** The registry the OpenAPI transforms read (not Zod's global one). */
export const apiSchemaRegistry = z.registry<{ id?: string }>();
for (const [id, schema] of Object.entries(apiComponentSchemas)) {
  apiSchemaRegistry.add(schema, { id });
}
