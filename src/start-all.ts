/**
 * The API and the job worker in one container, for a host with one process
 * per service (Render's free plan has no background workers):
 *
 *   node dist/start-all.js            # API + worker
 *   node dist/start-all.js --migrate  # apply migrations first, then both
 *
 * Where a separate worker service is possible, run dist/server.js and
 * dist/worker.js as two services instead: they scale and restart apart.
 */
import path from "node:path";
import { jsonLog, supervise, type StepSpec } from "./launcher/supervise.js";

const KNOWN_FLAGS = new Set(["--migrate"]);

async function main(): Promise<number> {
  const flags = process.argv.slice(2);
  const unknown = flags.filter((f) => !KNOWN_FLAGS.has(f));
  if (unknown.length > 0) {
    jsonLog("error", `Unknown argument: ${unknown.join(" ")}`, {
      usage: "node dist/start-all.js [--migrate]",
    });
    return 2;
  }

  const steps: StepSpec[] = [];
  if (flags.includes("--migrate")) {
    steps.push({
      name: "database migrations",
      args: [
        path.join(
          path.dirname(require.resolve("prisma/package.json")),
          "build",
          "index.js",
        ),
        "migrate",
        "deploy",
      ],
      // A database that scales to zero (Neon's free plan) can refuse the
      // first connection while it wakes up.
      attempts: 3,
      retryDelayMs: 5_000,
    });
  }

  return supervise({
    steps,
    processes: [
      { name: "api", args: [path.join(__dirname, "server.js")] },
      { name: "worker", args: [path.join(__dirname, "worker.js")] },
    ],
  });
}

void main().then((code) => process.exit(code));
