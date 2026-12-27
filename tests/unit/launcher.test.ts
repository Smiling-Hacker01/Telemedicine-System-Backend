import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  supervise,
  type SuperviseOptions,
} from "../../src/launcher/supervise.js";

/**
 * Real child processes. Windows has no catchable SIGTERM (kill() ends the
 * process at once), so the tests that rely on a child stopping cleanly run
 * on Linux and macOS only; CI runs them on Linux.
 */
const posix = process.platform !== "win32";

describe("supervise", () => {
  let dir: string;
  const script = (name: string, body: string) => {
    const file = path.join(dir, `${name}.js`);
    writeFileSync(file, body);
    return file;
  };
  const marker = (name: string) => path.join(dir, `${name}.marker`);
  let scripts: Record<string, string>;
  const logs: { level: string; msg: string }[] = [];
  const log: SuperviseOptions["log"] = (level, msg) => {
    logs.push({ level, msg });
  };

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "launcher-"));
    scripts = {
      ok: script("ok", "process.exit(0)"),
      fail: script("fail", "process.exit(3)"),
      // Fails until it has run `times` times; counts in a file.
      flaky: script(
        "flaky",
        `const fs = require("fs");
         const [file, times] = process.argv.slice(2);
         const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1;
         fs.writeFileSync(file, String(n));
         process.exit(n >= Number(times) ? 0 : 1);`,
      ),
      // Runs until SIGTERM, then records it and exits 0.
      long: script(
        "long",
        `const fs = require("fs");
         const [file] = process.argv.slice(2);
         fs.writeFileSync(file, "started");
         process.on("SIGTERM", () => { fs.writeFileSync(file, "stopped"); process.exit(0); });
         setInterval(() => {}, 1000);`,
      ),
      stubborn: script(
        "stubborn",
        `process.on("SIGTERM", () => {});
         setInterval(() => {}, 1000);`,
      ),
      later: script("later", "setTimeout(() => process.exit(4), 300)"),
    };
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const waitFor = async (check: () => boolean, ms = 5_000) => {
    const until = Date.now() + ms;
    while (!check()) {
      if (Date.now() > until) throw new Error("timed out waiting");
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  it("a step that keeps failing stops everything before it starts", async () => {
    const started = marker("never");
    const code = await supervise({
      steps: [
        {
          name: "migrate",
          args: [scripts.fail!],
          attempts: 2,
          retryDelayMs: 10,
        },
      ],
      processes: [{ name: "api", args: [scripts.long!, started] }],
      log,
      signals: new EventEmitter() as never,
    });
    expect(code).toBe(1);
    expect(existsSync(started)).toBe(false);
    expect(logs.map((l) => l.msg)).toEqual(
      expect.arrayContaining([
        "migrate failed; trying again",
        "migrate failed; not starting",
      ]),
    );
  });

  it("a step is tried again, and the processes start once it passes", async () => {
    const counter = marker("flaky");
    const code = await supervise({
      steps: [
        {
          name: "migrate",
          args: [scripts.flaky!, counter, "2"],
          attempts: 3,
          retryDelayMs: 10,
        },
      ],
      processes: [{ name: "api", args: [scripts.later!] }],
      log,
      signals: new EventEmitter() as never,
    });
    expect(readFileSync(counter, "utf8")).toBe("2");
    // The api then stopped on its own: an error for the host to restart.
    expect(code).toBe(1);
  });

  it.skipIf(!posix)(
    "one process stopping on its own stops the others, with an error",
    async () => {
      const worker = marker("worker-a");
      const code = await supervise({
        processes: [
          { name: "api", args: [scripts.later!] },
          { name: "worker", args: [scripts.long!, worker] },
        ],
        log,
        signals: new EventEmitter() as never,
      });
      expect(code).toBe(1);
      expect(readFileSync(worker, "utf8")).toBe("stopped");
      expect(
        logs.some((l) => l.msg === "api stopped on its own; stopping the rest"),
      ).toBe(true);
    },
  );

  it.skipIf(!posix)("SIGTERM stops every process cleanly", async () => {
    const signals = new EventEmitter();
    const api = marker("api-b");
    const worker = marker("worker-b");
    const run = supervise({
      processes: [
        { name: "api", args: [scripts.long!, api] },
        { name: "worker", args: [scripts.long!, worker] },
      ],
      log,
      signals: signals as never,
    });
    await waitFor(() => existsSync(api) && existsSync(worker));
    signals.emit("SIGTERM");
    expect(await run).toBe(0);
    expect(readFileSync(api, "utf8")).toBe("stopped");
    expect(readFileSync(worker, "utf8")).toBe("stopped");
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it.skipIf(!posix)(
    "a process that ignores SIGTERM is killed after the grace period",
    async () => {
      const signals = new EventEmitter();
      const started = Date.now();
      const run = supervise({
        processes: [{ name: "api", args: [scripts.stubborn!] }],
        graceMs: 300,
        log,
        signals: signals as never,
      });
      await new Promise((r) => setTimeout(r, 300));
      signals.emit("SIGTERM");
      expect(await run).toBe(1);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(
        logs.some((l) => l.msg === "api did not stop in time; killing it"),
      ).toBe(true);
    },
  );

  it("a signal during the steps starts nothing, even if the step will not stop", async () => {
    const signals = new EventEmitter();
    const started = marker("never-2");
    const run = supervise({
      steps: [{ name: "migrate", args: [scripts.stubborn!] }],
      processes: [{ name: "api", args: [scripts.long!, started] }],
      graceMs: 300,
      log,
      signals: signals as never,
    });
    await new Promise((r) => setTimeout(r, 300));
    signals.emit("SIGTERM");
    expect(await run).toBe(0);
    expect(existsSync(started)).toBe(false);
  });
});
