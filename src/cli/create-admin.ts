/**
 * Creates an administrator account.
 *
 *   node dist/cli/create-admin.js --email ops@example.com \
 *     --first-name Asha --last-name Rao
 *
 * The password is asked for twice without being shown. It is never taken
 * from an argument or a variable, which would leave it in shell history or
 * the process list. When standard input is not a terminal, its first line
 * is the password (for automation that reads it from a secret store).
 */
/* eslint-disable no-console -- a command-line tool answers on the terminal */
import { ZodError } from "zod";
import { prisma } from "../config/database.js";
import {
  AccountExistsError,
  ADMIN_PASSWORD_MIN_LENGTH,
  createAdminAccount,
  parseCliArgs,
  UsageError,
} from "./admin-account.js";

const USAGE =
  "Usage: node dist/cli/create-admin.js --email <address> --first-name <name> --last-name <name>";

/** Reads a line from the terminal without echoing it. */
function askHidden(question: string): Promise<string> {
  const input = process.stdin;
  return new Promise((resolve, reject) => {
    let value = "";
    process.stdout.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const done = (err?: Error) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener("data", onData);
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new UsageError("Cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    input.on("data", onData);
  });
}

async function readPiped(): Promise<string> {
  let all = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) all += chunk;
  return all.split(/\r?\n/)[0] ?? "";
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) return readPiped();
  console.log(
    `The password needs ${ADMIN_PASSWORD_MIN_LENGTH} or more characters, with upper and lower case letters, a digit and a symbol.`,
  );
  const first = await askHidden("Password: ");
  const second = await askHidden("Password again: ");
  if (first !== second) throw new UsageError("The passwords do not match");
  return first;
}

async function main(): Promise<number> {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const password = await readPassword();
    const admin = await createAdminAccount({ ...args, password });
    console.log(`Created admin ${admin.email} (${admin.id}).`);
    console.log(
      "Sign in to the web app: it asks for two-step sign-in to be set up before any admin page opens.",
    );
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(err.message);
      console.error(USAGE);
      return 2;
    }
    if (err instanceof ZodError) {
      for (const issue of err.issues) {
        console.error(`${issue.path.join(".") || "input"}: ${issue.message}`);
      }
      return 1;
    }
    if (err instanceof AccountExistsError) {
      console.error(err.message);
      return 1;
    }
    console.error("Could not create the admin:", err);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main().then((code) => process.exit(code));
