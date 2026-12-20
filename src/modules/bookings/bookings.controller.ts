import { FastifyRequest, FastifyReply } from "fastify";
import { bookingsService, BookingsService } from "./bookings.service.js";
import type {
  CancelBookingInput,
  CreateBookingInput,
  QueryBookingsInput,
} from "./bookings.schemas.js";
import { saveIdempotentResponse } from "../../shared/middleware/idempotency.middleware.js";

export class BookingsController {
  constructor(private service: BookingsService = bookingsService) {}

  createBooking = async (
    request: FastifyRequest<{ Body: CreateBookingInput }>,
    reply: FastifyReply,
  ) => {
    const patientId = request.user!.userId;
    const idempotencyKey = request.headers["idempotency-key"] as
      string | undefined;

    const consultation = await this.service.createBooking(
      patientId,
      request.body,
      idempotencyKey,
      request.ip,
      request.headers["user-agent"],
      request.correlationId,
    );

    const responsePayload = {
      success: true,
      message: "Consultation booked successfully. Proceed to payment.",
      data: { consultation },
      correlationId: request.correlationId,
    };

    if (idempotencyKey && idempotencyKey.trim().length > 0) {
      await saveIdempotentResponse(
        idempotencyKey.trim(),
        request.url,
        201,
        responsePayload,
        request.body,
      );
    }

    return reply.status(201).send(responsePayload);
  };

  getBookingById = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.getBookingById(request.params.id, {
      userId: request.user!.userId,
      role: request.user!.role,
    });

    return reply.status(200).send({
      success: true,
      data: { consultation },
      correlationId: request.correlationId,
    });
  };

  getMyBookings = async (
    request: FastifyRequest<{ Querystring: QueryBookingsInput }>,
    reply: FastifyReply,
  ) => {
    const result = await this.service.getMyBookings(
      {
        userId: request.user!.userId,
        role: request.user!.role,
      },
      request.query,
    );

    return reply.status(200).send({
      success: true,
      data: result.items,
      meta: result.meta,
      correlationId: request.correlationId,
    });
  };

  cancelBooking = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: CancelBookingInput;
    }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.cancelBooking(
      request.params.id,
      {
        userId: request.user!.userId,
        role: request.user!.role,
      },
      request.body,
      request.ip,
      request.headers["user-agent"],
      request.correlationId,
    );

    return reply.status(200).send({
      success: true,
      message: "Consultation booking cancelled successfully",
      data: { consultation },
      correlationId: request.correlationId,
    });
  };
}

export const bookingsController = new BookingsController();
