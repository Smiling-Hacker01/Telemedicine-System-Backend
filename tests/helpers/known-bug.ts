import { it } from "vitest";

/**
 * Regression test for a bug from the audit that is not fixed yet.
 * The test asserts the CORRECT behaviour, so today it fails and `it.fails`
 * keeps CI green. When the fix lands, change `knownBug(...)` to `it(...)`.
 *
 * Run with SHOW_KNOWN_BUGS=1 to execute them as normal tests and see exactly
 * why each one fails (used to confirm a test fails for the right reason).
 */
export const knownBug: typeof it.fails =
  process.env.SHOW_KNOWN_BUGS === "1" ? (it as typeof it.fails) : it.fails;
