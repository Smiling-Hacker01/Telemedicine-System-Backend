/**
 * Runs several Node processes as one unit, for hosts that give a service a
 * single process (Render's free web service has no background workers).
 *
 * - Steps run first, one after another; a step that keeps failing stops
 *   everything (a migration that cannot apply must not start the API).
 * - Then every long-running process starts. If one ends on its own, the
 *   others are stopped and the unit exits with an error, so the host
 *   restarts the whole container instead of running half of it.
 * - SIGTERM or SIGINT is passed to every process; each gets `graceMs` to
 *   finish before it is killed.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface ProcessSpec {
  name: string;
  /** Arguments to `node` (script path first). */
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface StepSpec extends ProcessSpec {
  /** Attempts before giving up (a database waking from sleep may refuse the first). */
  attempts?: number;
  /** Wait between attempts. */
  retryDelayMs?: number;
}

export interface SuperviseOptions {
  steps?: StepSpec[];
  processes: ProcessSpec[];
  graceMs?: number;
  /** Where to report what happens (one JSON line each by default). */
  log?: (level: "info" | "warn" | "error", msg: string, extra?: object) => void;
  /** The process whose signals are handled (tests pass their own emitter). */
  signals?: Pick<NodeJS.Process, "on" | "off">;
}

const DEFAULT_GRACE_MS = 25_000;

export function jsonLog(
  level: "info" | "warn" | "error",
  msg: string,
  extra: object = {},
): void {
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    component: "launcher",
    msg,
    ...extra,
  });
  (level === "info" ? process.stdout : process.stderr).write(`${line}\n`);
}

function start(spec: ProcessSpec): ChildProcess {
  return spawn(process.execPath, spec.args, {
    stdio: "inherit",
    env: spec.env ?? process.env,
  });
}

function exitOf(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.once("error", () => resolve(1));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Running {
  name: string;
  child: ChildProcess;
}

const alive = (child: ChildProcess) =>
  child.exitCode === null && child.signalCode === null;

/** Resolves with the exit code the launcher should end with. */
export async function supervise(options: SuperviseOptions): Promise<number> {
  const log = options.log ?? jsonLog;
  const signals = options.signals ?? process;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  let stopping = false;
  let current: Running[] = [];
  let hardKill: NodeJS.Timeout | undefined;

  /** Asks every running process to stop, and kills any still there after graceMs. */
  const stopAll = (signal: NodeJS.Signals) => {
    stopping = true;
    for (const { child } of current) if (alive(child)) child.kill(signal);
    clearTimeout(hardKill);
    hardKill = setTimeout(() => {
      for (const { name, child } of current) {
        if (alive(child)) {
          log("warn", `${name} did not stop in time; killing it`);
          child.kill("SIGKILL");
        }
      }
    }, graceMs);
    hardKill.unref();
  };

  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) return;
    log("info", `Received ${signal}; stopping`, { processes: current.length });
    stopAll(signal);
  };
  const onTerm = () => onSignal("SIGTERM");
  const onInt = () => onSignal("SIGINT");
  signals.on("SIGTERM", onTerm);
  signals.on("SIGINT", onInt);

  try {
    for (const step of options.steps ?? []) {
      const attempts = Math.max(1, step.attempts ?? 1);
      for (let attempt = 1; ; attempt++) {
        if (stopping) return 0;
        log("info", `Running ${step.name}`, { attempt, attempts });
        const child = start(step);
        current = [{ name: step.name, child }];
        const code = await exitOf(child);
        current = [];
        if (stopping) return 0;
        if (code === 0) break;
        if (attempt >= attempts) {
          log("error", `${step.name} failed; not starting`, { code });
          return 1;
        }
        log("warn", `${step.name} failed; trying again`, { code, attempt });
        await sleep(step.retryDelayMs ?? 5_000);
      }
    }

    if (stopping) return 0;
    current = options.processes.map((spec) => ({
      name: spec.name,
      child: start(spec),
    }));
    log("info", "Started", {
      processes: current.map(({ name, child }) => ({ name, pid: child.pid })),
    });

    const exits = current.map(({ name, child }) =>
      exitOf(child).then((code) => ({ name, code })),
    );
    const first = await Promise.race(exits);
    const unexpected = !stopping;
    if (unexpected) {
      log("error", `${first.name} stopped on its own; stopping the rest`, {
        code: first.code,
      });
      stopAll("SIGTERM");
    }
    const results = await Promise.all(exits);

    if (unexpected) return 1;
    const failed = results.filter((r) => r.code !== 0);
    if (failed.length > 0) {
      log("warn", "Stopped with errors", { failed });
      return 1;
    }
    log("info", "Stopped cleanly");
    return 0;
  } finally {
    clearTimeout(hardKill);
    signals.off("SIGTERM", onTerm);
    signals.off("SIGINT", onInt);
  }
}
