import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { bookingsController } from "./bookings.controller.js";
import {
  authenticateToken,
  requireRoles,
  requireVerifiedEmail,
} from "../../shared/middleware/auth.middleware.js";
import { idempotencyMiddleware } from "../../shared/middleware/idempotency.middleware.js";
import { z } from "zod";
import { idParams } from "../../shared/validation/schemas.js";
import { paginated, success } from "../../shared/http/response-schemas.js";
import { consultationSchema } from "../consultations/consultations.dto.js";
import {
  bookingReferenceParams,
  cancelBookingSchema,
  createBookingSchema,
  queryBookingsSchema,
  rescheduleBookingSchema,
  type CancelBookingInput,
  type CreateBookingInput,
  type QueryBookingsInput,
  type RescheduleBookingInput,
} from "./bookings.schemas.js";

const tags = ["Bookings"];
const consultationResponse = success(
  z.object({ consultation: consultationSchema }),
);

export async function bookingsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Patient creates booking with idempotency support
  app.post<{ Body: CreateBookingInput }>(
    "/",
    {
      schema: {
        tags,
        body: createBookingSchema,
        response: { 201: consultationResponse },
      },
      preHandler: [
        authenticateToken,
        requireRoles([UserRole.PATIENT]),
        // Phase 9: unverified accounts may sign in but not book.
        requireVerifiedEmail,
        idempotencyMiddleware,
      ],
    },
    bookingsController.createBooking,
  );

  // Get user's own bookings
  app.get<{ Querystring: QueryBookingsInput }>(
    "/my-bookings",
    {
      schema: {
        tags,
        querystring: queryBookingsSchema,
        response: { 200: paginated(consultationSchema) },
      },
      preHandler: [
        authenticateToken,
        requireRoles([UserRole.PATIENT, UserRole.DOCTOR]),
      ],
    },
    bookingsController.getMyBookings,
  );

  // Get specific booking by ID
  app.get<{ Params: { id: string } }>(
    "/:id",
    {
      schema: {
        tags,
        params: idParams,
        response: { 200: consultationResponse },
      },
      preHandler: [authenticateToken],
    },
    bookingsController.getBookingById,
  );

  // Look a booking up by the reference the patient was given (Phase 10).
  app.get<{ Params: { reference: string } }>(
    "/by-reference/:reference",
    {
      schema: {
        tags,
        params: bookingReferenceParams,
        response: { 200: consultationResponse },
      },
      preHandler: [authenticateToken],
    },
    bookingsController.getBookingByReference,
  );

  // Move a confirmed booking to another slot of the same doctor (Phase 10).
  app.post<{ Params: { id: string }; Body: RescheduleBookingInput }>(
    "/:id/reschedule",
    {
      schema: {
        tags,
        params: idParams,
        body: rescheduleBookingSchema,
        response: { 200: consultationResponse },
      },
      preHandler: [
        authenticateToken,
        requireRoles([UserRole.PATIENT]),
        idempotencyMiddleware,
      ],
    },
    bookingsController.rescheduleBooking,
  );

  // Cancel booking
  app.post<{ Params: { id: string }; Body: CancelBookingInput }>(
    "/:id/cancel",
    {
      schema: {
        tags,
        params: idParams,
        body: cancelBookingSchema,
        response: { 200: consultationResponse },
      },
      preHandler: [authenticateToken],
    },
    bookingsController.cancelBooking,
  );
}
