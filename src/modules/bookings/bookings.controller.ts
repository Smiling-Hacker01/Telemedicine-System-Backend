import { FastifyRequest, FastifyReply } from "fastify";
import { bookingsService, BookingsService } from "./bookings.service.js";
import type {
  CancelBookingInput,
  CreateBookingInput,
  QueryBookingsInput,
  RescheduleBookingInput,
} from "./bookings.schemas.js";
import { requestMeta } from "../../shared/http/request-meta.js";
import { toConsultationDto } from "../consultations/consultations.dto.js";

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
      data: { consultation: toConsultationDto(consultation) },
      correlationId: request.correlationId,
    });
  };

  getBookingById = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.getBookingById(
      request.params.id,
      { userId: request.user!.userId, role: request.user!.role },
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      data: { consultation: toConsultationDto(consultation) },
      correlationId: request.correlationId,
    });
  };

  getBookingByReference = async (
    request: FastifyRequest<{ Params: { reference: string } }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.getBookingByReference(
      request.params.reference,
      { userId: request.user!.userId, role: request.user!.role },
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      data: { consultation: toConsultationDto(consultation) },
      correlationId: request.correlationId,
    });
  };

  rescheduleBooking = async (
    request: FastifyRequest<{
      Params: { id: string };
      Body: RescheduleBookingInput;
    }>,
    reply: FastifyReply,
  ) => {
    const consultation = await this.service.rescheduleBooking(
      request.params.id,
      request.user!.userId,
      request.body,
      requestMeta(request),
    );

    return reply.status(200).send({
      success: true,
      message: "Consultation rescheduled. Your payment is unchanged.",
      data: { consultation: toConsultationDto(consultation) },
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
      data: result.items.map((c) => toConsultationDto(c)),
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
      data: { consultation: toConsultationDto(consultation) },
      correlationId: request.correlationId,
    });
  };
}

export const bookingsController = new BookingsController();
