import { z } from "zod";
import { UserRole } from "@prisma/client";
import {
  dateTime,
  decimalString,
  noContent,
  success,
} from "../../shared/http/response-schemas.js";

export const sessionUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z.nativeEnum(UserRole),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  mfaEnabled: z.boolean(),
});

export const tokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.string(),
  refreshTokenExpiresAt: z.string(),
});

const session = z.object({ user: sessionUserSchema, tokens: tokensSchema });

export const loginResultSchema = z.discriminatedUnion("mfaRequired", [
  z.object({
    mfaRequired: z.literal(true),
    mfaTicket: z.string(),
    user: z.object({
      id: z.string(),
      email: z.string(),
      role: z.nativeEnum(UserRole),
    }),
  }),
  session.extend({
    mfaRequired: z.literal(false),
    notice: z.string().optional(),
  }),
]);

/** The caller's own account: the only place their personal profile is served. */
export const meSchema = z.object({
  user: z.object({
    id: z.string(),
    email: z.string(),
    role: z.nativeEnum(UserRole),
    isActive: z.boolean(),
    mfaEnabled: z.boolean(),
    profile: z
      .object({
        firstName: z.string(),
        lastName: z.string(),
        phone: z.string().nullable(),
        dateOfBirth: dateTime.nullable(),
        gender: z.string().nullable(),
        bloodGroup: z.string().nullable(),
        address: z.string().nullable(),
        emergencyContact: z.string().nullable(),
      })
      .nullable(),
    doctor: z
      .object({
        id: z.string(),
        licenseNumber: z.string(),
        specialties: z.array(z.string()),
        experienceYears: z.number().int(),
        consultationFee: decimalString,
        rating: decimalString,
        totalReviews: z.number().int(),
        bio: z.string().nullable(),
        isVerified: z.boolean(),
      })
      .nullable(),
  }),
});

export const authResponses = {
  register: { 201: success(session) },
  login: { 200: success(loginResultSchema) },
  session: { 200: success(session) },
  recoveryLogin: {
    200: success(session.extend({ remainingRecoveryCodes: z.number().int() })),
  },
  refresh: { 200: success(z.object({ tokens: tokensSchema })) },
  setupMfa: { 200: success(z.object({ secret: z.string(), uri: z.string() })) },
  verifyMfa: {
    200: success(
      z.object({
        mfaEnabled: z.literal(true),
        recoveryCodes: z.array(z.string()),
        tokens: tokensSchema,
      }),
    ),
  },
  disableMfa: { 200: success(z.object({ mfaEnabled: z.literal(false) })) },
  me: { 200: success(meSchema) },
  noContent: { 204: noContent },
};
