/**
 * The command that creates a production system's first administrator, run
 * against the real Postgres test database, both as a function and as the
 * command an operator types.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { UserRole } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import {
  AccountExistsError,
  adminAccountSchema,
  createAdminAccount,
  parseCliArgs,
  UsageError,
} from "../../src/cli/admin-account.js";
import { buildTestApp, TestData } from "../helpers/index.js";

const PASSWORD = "Admin-Pass-2026!";
const address = () => `ops.${randomUUID().slice(0, 8)}@test.divish.local`;

describe("create-admin", () => {
  let app: FastifyInstance;
  const data = new TestData();
  const created: string[] = [];

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({
      where: { resourceId: { in: created } },
    });
    for (const id of created) data.trackUser(id);
    await data.cleanup();
    await app.close();
  });

  it("creates a verified admin who must set up two-step sign-in", async () => {
    const email = address();
    const admin = await createAdminAccount({
      email: `  ${email.toUpperCase()} `,
      firstName: " Asha ",
      lastName: "Rao",
      password: PASSWORD,
    });
    created.push(admin.id);
    expect(admin.email).toBe(email);

    const user = await prisma.user.findUniqueOrThrow({
      where: { id: admin.id },
      include: { profile: true, passwordHistory: true },
    });
    expect(user.role).toBe(UserRole.ADMIN);
    expect(user.isEmailVerified).toBe(true);
    expect(user.mfaEnabled).toBe(false);
    expect(user.passwordHash).not.toContain(PASSWORD);
    expect(user.passwordHistory).toHaveLength(1);
    expect(user.profile).toMatchObject({ firstName: "Asha", lastName: "Rao" });

    const audit = await prisma.auditLog.findFirst({
      where: { action: "ADMIN_ACCOUNT_CREATED", resourceId: admin.id },
    });
    expect(audit).toMatchObject({ actorId: null, actorRole: "SYSTEM" });

    // Signs in, and every admin route waits for two-step sign-in.
    const signIn = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password: PASSWORD },
    });
    expect(signIn.statusCode).toBe(200);
    const body = signIn.json().data;
    expect(body.mfaRequired).toBe(false);
    expect(body.user.role).toBe("ADMIN");
    const adminRoute = await app.inject({
      method: "GET",
      url: "/api/v1/admin/analytics",
      headers: { authorization: `Bearer ${body.tokens.accessToken}` },
    });
    expect(adminRoute.statusCode).toBe(403);
  });

  it("never touches an existing account", async () => {
    const patient = await data.createPatient();
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: patient.id },
    });
    await expect(
      createAdminAccount({
        email: before.email,
        firstName: "Asha",
        lastName: "Rao",
        password: PASSWORD,
      }),
    ).rejects.toBeInstanceOf(AccountExistsError);
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: patient.id },
    });
    expect(after.role).toBe(before.role);
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it("two at once with one address make one account", async () => {
    const email = address();
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        createAdminAccount({
          email,
          firstName: "Asha",
          lastName: "Rao",
          password: PASSWORD,
        }),
      ),
    );
    const made = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    expect(made).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      AccountExistsError,
    );
    created.push((made[0] as PromiseFulfilledResult<{ id: string }>).value.id);
  });

  it("asks admins for a longer password than other accounts", () => {
    const ok = { email: "a@b.in", firstName: "A", lastName: "B" };
    const problems = (password: string) => {
      const r = adminAccountSchema.safeParse({ ...ok, password });
      return r.success ? [] : r.error.issues.map((i) => i.message);
    };
    expect(problems(PASSWORD)).toEqual([]);
    expect(problems("Short-1a!")).toEqual([
      "Admin passwords must be at least 12 characters long",
    ]);
    expect(problems("alllowercase-long1")).toContain(
      "Password must contain at least one uppercase letter",
    );
    expect(
      adminAccountSchema.safeParse({ ...ok, email: "nope", password: PASSWORD })
        .success,
    ).toBe(false);
  });

  it("reads its arguments", () => {
    expect(
      parseCliArgs([
        "--email",
        "a@b.in",
        "--first-name=Asha",
        "--last-name",
        "Rao",
      ]),
    ).toEqual({ email: "a@b.in", firstName: "Asha", lastName: "Rao" });
    expect(() => parseCliArgs(["--email", "a@b.in"])).toThrow(
      "Missing --first-name, --last-name",
    );
    expect(() => parseCliArgs(["--email", "--first-name", "A"])).toThrow(
      "--email needs a value",
    );
    expect(() => parseCliArgs(["--password", "x"])).toThrow(UsageError);
  });

  describe("as a command", () => {
    const run = (args: string[], stdin: string) =>
      new Promise<{ code: number | null; out: string; err: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            ["--import", "tsx", "src/cli/create-admin.ts", ...args],
            { env: { ...process.env, NODE_ENV: "test", LOG_LEVEL: "silent" } },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (c) => (out += c));
          child.stderr.on("data", (c) => (err += c));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, out, err }));
          child.stdin.end(stdin);
        },
      );

    it("creates the admin with the password from standard input", async () => {
      const email = address();
      const result = await run(
        ["--email", email, "--first-name", "Asha", "--last-name", "Rao"],
        `${PASSWORD}\n`,
      );
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      expect(result.out).toContain(`Created admin ${email}`);
      expect(result.out).not.toContain(PASSWORD);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      created.push(user.id);
      expect(user.role).toBe(UserRole.ADMIN);
    }, 60_000);

    it("explains what is wrong and creates nothing", async () => {
      const email = address();
      const weak = await run(
        ["--email", email, "--first-name", "Asha", "--last-name", "Rao"],
        "weak\n",
      );
      expect(weak.code).toBe(1);
      expect(weak.err).toContain("password: Password must be at least 8");
      expect(await prisma.user.findUnique({ where: { email } })).toBeNull();

      const usage = await run(["--email", email], `${PASSWORD}\n`);
      expect(usage.code).toBe(2);
      expect(usage.err).toContain("Usage: node dist/cli/create-admin.js");
    }, 60_000);
  });
});
