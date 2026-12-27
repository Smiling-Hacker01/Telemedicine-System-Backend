/**
 * Creating an administrator from the server's command line. Public sign-up
 * offers only patient and doctor accounts, and the seed script is for
 * development data, so this is how a production system gets its first admin.
 */
import { Prisma, UserRole } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../config/database.js";
import { auditService } from "../shared/security/audit.service.js";
import { hashPassword } from "../shared/security/hash.js";
import { email, newPassword, text } from "../shared/validation/schemas.js";

/** Admins can reach every record, so their passwords are longer. */
export const ADMIN_PASSWORD_MIN_LENGTH = 12;

export const adminAccountSchema = z.object({
  email,
  firstName: text(1, 100),
  lastName: text(1, 100),
  password: newPassword.refine(
    (p) => p.length >= ADMIN_PASSWORD_MIN_LENGTH,
    `Admin passwords must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters long`,
  ),
});

export type AdminAccountInput = z.input<typeof adminAccountSchema>;

export class AccountExistsError extends Error {
  constructor(readonly email: string) {
    super(`An account with ${email} already exists`);
    this.name = "AccountExistsError";
  }
}

/**
 * Creates an admin whose email counts as verified (the operator typed it on
 * the server). Two-step sign-in is set up at the first sign-in: until then
 * every admin route refuses the account. Never changes an existing account.
 */
export async function createAdminAccount(
  input: AdminAccountInput,
): Promise<{ id: string; email: string }> {
  const data = adminAccountSchema.parse(input);
  const existing = await prisma.user.findUnique({
    where: { email: data.email },
    select: { id: true },
  });
  if (existing) throw new AccountExistsError(data.email);

  const passwordHash = await hashPassword(data.password);
  let user: { id: string; email: string };
  try {
    user = await prisma.user.create({
      data: {
        email: data.email,
        passwordHash,
        role: UserRole.ADMIN,
        isEmailVerified: true,
        passwordHistory: { create: { passwordHash } },
        profile: {
          create: { firstName: data.firstName, lastName: data.lastName },
        },
      },
      select: { id: true, email: true },
    });
  } catch (err) {
    // Someone created the same address in between.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new AccountExistsError(data.email);
    }
    throw err;
  }

  await auditService.record({
    actorRole: "SYSTEM",
    action: "ADMIN_ACCOUNT_CREATED",
    resourceType: "User",
    resourceId: user.id,
    metadata: { via: "command line" },
  });
  return user;
}

export interface CliArgs {
  email: string;
  firstName: string;
  lastName: string;
}

const FLAGS = {
  "--email": "email",
  "--first-name": "firstName",
  "--last-name": "lastName",
} as const;

/** Reads `--email a@b --first-name A --last-name B` (or `--flag=value`). */
export function parseCliArgs(argv: readonly string[]): CliArgs {
  const found: Partial<CliArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = FLAGS[flag as keyof typeof FLAGS];
    if (!key) throw new UsageError(`Unknown argument: ${arg}`);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flag} needs a value`);
    }
    found[key] = value;
  }
  const missing = Object.entries(FLAGS)
    .filter(([, key]) => !found[key])
    .map(([flag]) => flag);
  if (missing.length > 0) {
    throw new UsageError(`Missing ${missing.join(", ")}`);
  }
  return found as CliArgs;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}
