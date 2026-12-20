import { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { UserRole } from "@prisma/client";
import { bookingsController } from "./bookings.controller.js";
import {
  authenticateToken,
  requireRoles,
} from "../../shared/middleware/auth.middleware.js";
import { idempotencyMiddleware } from "../../shared/middleware/idempotency.middleware.js";
import { idParams } from "../../shared/validation/schemas.js";
import {
  cancelBookingSchema,
  createBookingSchema,
  queryBookingsSchema,
  type CancelBookingInput,
  type CreateBookingInput,
  type QueryBookingsInput,
} from "./bookings.schemas.js";

const tags = ["Bookings"];

export async function bookingsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  // Patient creates booking with idempotency support
  app.post<{ Body: CreateBookingInput }>(
    "/",
    {
      schema: { tags, body: createBookingSchema },
      preHandler: [
        authenticateToken,
        requireRoles([UserRole.PATIENT]),
        idempotencyMiddleware,
      ],
    },
    bookingsController.createBooking,
  );

  // Get user's own bookings
  app.get<{ Querystring: QueryBookingsInput }>(
    "/my-bookings",
    {
      schema: { tags, querystring: queryBookingsSchema },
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
    { schema: { tags, params: idParams }, preHandler: [authenticateToken] },
    bookingsController.getBookingById,
  );

  // Cancel booking
  app.post<{ Params: { id: string }; Body: CancelBookingInput }>(
    "/:id/cancel",
    {
      schema: { tags, params: idParams, body: cancelBookingSchema },
      preHandler: [authenticateToken],
    },
    bookingsController.cancelBooking,
  );
}
