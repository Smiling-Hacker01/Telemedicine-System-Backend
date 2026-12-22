/**
 * A user's own notifications and preferences (Phase 13). Any signed-in role.
 */
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { NotificationType } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { authenticateToken } from "../../shared/middleware/auth.middleware.js";
import { UnprocessableEntityError } from "../../shared/errors/app-error.js";
import {
  dateTime,
  paginated,
  success,
} from "../../shared/http/response-schemas.js";
import { idParams, pagination } from "../../shared/validation/schemas.js";
import { isValidTimeZone } from "../../shared/utils/timezone.js";
import { pageOf } from "../reviews/reviews.routes.js";
import { notificationsService } from "./notifications.service.js";

const tags = ["Notifications"];

export const notificationSchema = z.object({
  id: z.string(),
  type: z.nativeEnum(NotificationType),
  title: z.string(),
  body: z.string(),
  /** Ids to open what it is about (consultationId, paymentId, ...). */
  data: z.record(z.string(), z.string()),
  read: z.boolean(),
  readAt: dateTime.nullable(),
  createdAt: dateTime,
});

export const preferencesSchema = z.object({
  bookingEmail: z.boolean(),
  paymentEmail: z.boolean(),
  reminderEmail: z.boolean(),
  reminderSms: z.boolean(),
  /** Null: DEFAULT_TIMEZONE. */
  timeZone: z.string().nullable(),
});

export const notificationsQuerySchema = z.object({
  ...pagination(100, 20),
  unread: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
});

export const updatePreferencesSchema = z
  .object({
    bookingEmail: z.boolean().optional(),
    paymentEmail: z.boolean().optional(),
    reminderEmail: z.boolean().optional(),
    reminderSms: z.boolean().optional(),
    timeZone: z
      .string()
      .max(64)
      .refine(isValidTimeZone, "timeZone must be an IANA time zone")
      .nullable()
      .optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, {
    message: "Give at least one preference to change",
  });

type Row = {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  data: unknown;
  readAt: Date | null;
  createdAt: Date;
};

export function toNotification(n: Row) {
  const data =
    n.data && typeof n.data === "object" && !Array.isArray(n.data)
      ? Object.fromEntries(
          Object.entries(n.data).filter(
            (e): e is [string, string] => typeof e[1] === "string",
          ),
        )
      : {};
  return {
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body,
    data,
    read: n.readAt !== null,
    readAt: n.readAt,
    createdAt: n.createdAt,
  };
}

export async function notificationsRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.addHook("onRequest", authenticateToken);

  app.get(
    "/",
    {
      schema: {
        tags,
        querystring: notificationsQuerySchema,
        response: { 200: paginated(notificationSchema) },
      },
    },
    async (request, reply) => {
      const found = await notificationsService.list(
        request.user!.userId,
        request.query,
      );
      return reply.status(200).send(
        pageOf(request, request.query, {
          items: found.items.map(toNotification),
          total: found.total,
        }),
      );
    },
  );

  app.get(
    "/unread-count",
    {
      schema: {
        tags,
        response: { 200: success(z.object({ unread: z.number().int() })) },
      },
    },
    async (request, reply) =>
      reply.status(200).send({
        success: true as const,
        data: {
          unread: await notificationsService.unreadCount(request.user!.userId),
        },
        correlationId: request.correlationId,
      }),
  );

  app.post(
    "/:id/read",
    {
      schema: {
        tags,
        params: idParams,
        response: {
          200: success(z.object({ notification: notificationSchema })),
        },
      },
    },
    async (request, reply) => {
      const row = await notificationsService.markRead(
        request.user!.userId,
        request.params.id,
      );
      return reply.status(200).send({
        success: true as const,
        data: { notification: toNotification(row) },
        correlationId: request.correlationId,
      });
    },
  );

  app.post(
    "/read-all",
    {
      schema: {
        tags,
        response: { 200: success(z.object({ marked: z.number().int() })) },
      },
    },
    async (request, reply) =>
      reply.status(200).send({
        success: true as const,
        data: {
          marked: await notificationsService.markAllRead(request.user!.userId),
        },
        correlationId: request.correlationId,
      }),
  );

  app.get(
    "/preferences",
    {
      schema: {
        tags,
        response: {
          200: success(z.object({ preferences: preferencesSchema })),
        },
      },
    },
    async (request, reply) =>
      reply.status(200).send({
        success: true as const,
        data: {
          preferences: await notificationsService.getPreferences(
            request.user!.userId,
          ),
        },
        correlationId: request.correlationId,
      }),
  );

  app.patch(
    "/preferences",
    {
      schema: {
        tags,
        body: updatePreferencesSchema,
        response: {
          200: success(z.object({ preferences: preferencesSchema })),
        },
      },
    },
    async (request, reply) => {
      const userId = request.user!.userId;
      if (request.body.reminderSms) {
        const profile = await prisma.profile.findUnique({
          where: { userId },
          select: { phone: true },
        });
        if (!profile?.phone) {
          throw new UnprocessableEntityError(
            "Add a phone number to your profile before turning on text reminders",
          );
        }
      }
      return reply.status(200).send({
        success: true as const,
        data: {
          preferences: await notificationsService.updatePreferences(
            userId,
            request.body,
          ),
        },
        correlationId: request.correlationId,
      });
    },
  );
}
