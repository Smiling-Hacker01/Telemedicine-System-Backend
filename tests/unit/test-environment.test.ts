import { describe, it, expect } from "vitest";
import { Prisma } from "@prisma/client";

/**
 * Guards against tests running on the wrong database. Importing @prisma/client
 * before the app config used to make Prisma load `.env` (the dev database).
 */
describe("Test environment isolation", () => {
  it("uses the dedicated test database and silent logging", async () => {
    void Prisma; // force the Prisma client module to load first, like real tests do
    const { env } = await import("../../src/config/environment.js");
    expect(env.NODE_ENV).toBe("test");
    expect(new URL(env.DATABASE_URL).pathname).toBe("/amrutam_test");
    expect(env.LOG_LEVEL).toBe("silent");
  });
});
