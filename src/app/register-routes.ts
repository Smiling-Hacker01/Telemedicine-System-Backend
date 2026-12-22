import { FastifyInstance } from "fastify";
import { authRoutes } from "../modules/auth/auth.routes.js";
import { doctorsRoutes } from "../modules/doctors/doctors.routes.js";
import { availabilityRoutes } from "../modules/availability/availability.routes.js";
import { bookingsRoutes } from "../modules/bookings/bookings.routes.js";
import { consultationsRoutes } from "../modules/consultations/consultations.routes.js";
import { consultationRecordsRoutes } from "../modules/consultations/records.routes.js";
import {
  consultationCallRoutes,
  videoWebhookRoutes,
} from "../modules/video/video.routes.js";
import { chatRoutes, registerChatSocket } from "../modules/chat/chat.routes.js";
import { prescriptionsRoutes } from "../modules/prescriptions/prescriptions.routes.js";
import { paymentsRoutes } from "../modules/payments/payments.routes.js";
import { searchRoutes } from "../modules/search/search.routes.js";
import { specialtiesRoutes } from "../modules/specialties/specialties.routes.js";
import { filesRoutes } from "../modules/files/files.routes.js";
import { medicinesRoutes } from "../modules/medicines/medicines.routes.js";
import { doctorEarningsRoutes } from "../modules/payments/money.routes.js";
import { doctorEarningsSeriesRoutes } from "../modules/admin/insight.routes.js";
import { reviewsRoutes } from "../modules/reviews/reviews.routes.js";
import { notificationsRoutes } from "../modules/notifications/notifications.routes.js";
import { patientsRoutes } from "../modules/patients/patients.routes.js";
import { adminRoutes } from "../modules/admin/admin.routes.js";
import { registerHealthAndMetricsRoutes } from "../infrastructure/observability/health.js";

export async function registerRoutes(app: FastifyInstance) {
  // Observability & Health endpoints
  await registerHealthAndMetricsRoutes(app);

  // Live chat: /ws/consultations/:id (Phase 11)
  await registerChatSocket(app);

  // API v1 Domain Modules
  await app.register(
    async (v1) => {
      await v1.register(authRoutes, { prefix: "/auth" });
      await v1.register(doctorsRoutes, { prefix: "/doctors" });
      await v1.register(doctorEarningsRoutes, { prefix: "/doctors" });
      await v1.register(doctorEarningsSeriesRoutes, { prefix: "/doctors" });
      // Reviews hang off consultations, doctors and themselves (Phase 13).
      await v1.register(reviewsRoutes);
      await v1.register(notificationsRoutes, { prefix: "/notifications" });
      await v1.register(availabilityRoutes, { prefix: "/availability" });
      await v1.register(bookingsRoutes, { prefix: "/bookings" });
      await v1.register(consultationsRoutes, { prefix: "/consultations" });
      await v1.register(consultationCallRoutes, { prefix: "/consultations" });
      await v1.register(chatRoutes, { prefix: "/consultations" });
      await v1.register(consultationRecordsRoutes, {
        prefix: "/consultations",
      });
      await v1.register(videoWebhookRoutes, { prefix: "/webhooks" });
      await v1.register(prescriptionsRoutes, { prefix: "/prescriptions" });
      await v1.register(medicinesRoutes, { prefix: "/medicines" });
      await v1.register(paymentsRoutes, { prefix: "/payments" });
      await v1.register(searchRoutes, { prefix: "/search" });
      await v1.register(specialtiesRoutes, { prefix: "/specialties" });
      await v1.register(filesRoutes, { prefix: "/files" });
      await v1.register(patientsRoutes, { prefix: "/patients" });
      await v1.register(adminRoutes, { prefix: "/admin" });
    },
    { prefix: "/api/v1" },
  );
}
