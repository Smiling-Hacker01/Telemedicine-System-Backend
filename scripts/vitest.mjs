/**
 * Runs Vitest from a normalised working directory.
 *
 * On Windows, a lower-case drive letter in the current directory (`d:\...`,
 * as VS Code terminals often have) makes Vitest load itself under two paths;
 * every test file then fails with "Cannot read properties of undefined
 * (reading 'config')". Elsewhere this only passes the arguments through.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const cwd = process.cwd().replace(/^[a-z]:/, (drive) => drive.toUpperCase());
const { status, error } = spawnSync(
  process.execPath,
  [
    path.join(cwd, "node_modules", "vitest", "vitest.mjs"),
    ...process.argv.slice(2),
  ],
  { cwd, stdio: "inherit" },
);
if (error) throw error;
process.exit(status ?? 1);
