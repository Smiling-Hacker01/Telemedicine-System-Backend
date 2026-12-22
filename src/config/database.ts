import { PrismaClient } from "@prisma/client";
import { logger } from "./logger.js";
import { env } from "./environment.js";

declare global {
  var __prisma: PrismaClient | undefined;
}

/**
 * The datasource URL with Prisma's pool size set from DATABASE_POOL_MAX
 * (QA-35). The env value wins over a `connection_limit` already in the URL,
 * so there is one place to size the pool.
 */
export function withConnectionLimit(url: string, limit: number): string {
  const parsed = new URL(url);
  parsed.searchParams.set("connection_limit", String(limit));
  return parsed.toString();
}

export const prisma =
  global.__prisma ||
  new PrismaClient({
    datasourceUrl: withConnectionLimit(env.DATABASE_URL, env.DATABASE_POOL_MAX),
    log:
      env.NODE_ENV === "development"
        ? [
            { emit: "event", level: "query" },
            { emit: "event", level: "error" },
            { emit: "event", level: "warn" },
          ]
        : [{ emit: "event", level: "error" }],
  });

if (env.NODE_ENV === "development") {
  global.__prisma = prisma;
  // @ts-expect-error Prisma event typing
  prisma.$on("query", (e: { query: string; duration: number }) => {
    logger.debug(
      { query: e.query, durationMs: e.duration },
      "Database query executed",
    );
  });
}

// @ts-expect-error Prisma event typing
prisma.$on("error", (e: { message: string }) => {
  logger.error({ error: e.message }, "Database error occurred");
});

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch (error) {
    logger.error({ error }, "Database health check failed");
    return false;
  }
}
