import { FastifyRequest, FastifyReply } from "fastify";
import { bookingsService, BookingsService } from "./bookings.service.js";
import type {
  CancelBookingInput,
  CreateBookingInput,
  QueryBookingsInput,
} from "./bookings.schemas.js";

function requestMeta(request: FastifyRequest) {
  return {
    ipAddress: request.ip,
    userAgent: request.headers["user-agent"],
    correlationId: request.correlationId,
  };
}

export class BookingsController {
  constructor(private service: BookingsService = bookingsService) {}

  createBooking = async (
    request: FastifyRequest<{ Body: CreateBookingInput }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.createBooking(
      request.user!.userId,
      request.body,
      requestMeta(request),
    );

    // The idempotency hook stores this response when the request carried a key.
    return reply.status(201).send({
      success: true,
      message: "Consultation booked successfully. Proceed to payment.",
      data: { consultation },
      correlationId: request.correlationId,
    });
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
      { userId: request.user!.userId, role: request.user!.role },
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
      { userId: request.user!.userId, role: request.user!.role },
      request.body,
      requestMeta(request),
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
