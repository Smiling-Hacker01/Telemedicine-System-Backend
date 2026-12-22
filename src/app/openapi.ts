/**
 * The OpenAPI document as committed in docs/api/openapi.json (QA-44).
 *
 * Built from the route schemas; `scripts/generate-openapi.ts` writes it and
 * `--check` (run in CI) fails when the committed file is out of date.
 */
import path from "path";
import type { FastifyInstance } from "fastify";

export const OPENAPI_PATH = path.resolve(
  process.cwd(),
  "docs/api/openapi.json",
);

/** The document as text: 2-space JSON with a trailing newline. */
export function renderOpenApi(app: FastifyInstance): string {
  return JSON.stringify(app.swagger(), null, 2) + "\n";
}
