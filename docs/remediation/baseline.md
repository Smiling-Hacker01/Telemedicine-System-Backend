# Remediation Baseline (Phase 0)

**Recorded:** 2026-12-20, branch `fix/remediation-phase-0` (cut from `origin/deploy` @ `c6c7047`)
**Stack:** Node 22.16, Prisma 6.19.3, Fastify 5.12.7, Postgres 16 and Redis 7 from `docker compose` (ports 5434 / 6380)

## 1. State Before Any Change

| Check | Result |
| :--- | :--- |
| `npm test` | 13 files, 45 tests passed, **but against the wrong database** (see 3.1) |
| Coverage | lines 75.36 %, branches 68.2 %, functions 75 % (thresholds 75 / 65 / 70: barely passing) |
| `npm run typecheck` | Pass |
| `npm run lint` | **Broken**: ESLint 9 needs a flat config, and `--ext` was removed |
| `npm run format:check` | **Fails** on `src/config/environment.ts` (CRLF working copy; the git index is LF) |

## 2. State After Phase 0

| Check | Result |
| :--- | :--- |
| `npm test` | 21 files, **116 passed, 1 todo**, stable across 3 full runs, now against `amrutam_test` |
| Coverage | lines 78.83 %, branches 73.64 %, functions 89.69 % |
| `npm run typecheck` | Pass |
| `npm run lint` | Pass (new `eslint.config.mjs`; CI now runs lint) |
| `npm run format:check` | Pass (`.gitattributes` forces LF) |
| Smoke (`scripts/smoke/smoke.sh`) against `npm run dev`-equivalent server | Baseline checks pass. The Phase 1 checks (`SMOKE_PHASE=1`) fail with 500 as expected. |

## 3. Problems Found While Building the Baseline

### 3.1 Tests ran against the development database (fixed)
Importing `@prisma/client` before `src/config/environment.ts` made Prisma auto-load `.env`. dotenv never overrides variables that are already set, so `DATABASE_URL` (and `LOG_LEVEL`) came from `.env`, which points at `amrutam_telemedicine`. Every local test run wrote into the dev database; it held 69 users, most of them leftover test data (`concurrency.doc…`, `pay.doc…`). CI wasn't affected because it has no `.env` file.

**Fix:** `vitest.config.ts` now injects `.env.test` into the worker environment before any module loads, and `tests/unit/test-environment.test.ts` fails if the tests ever point at a database other than `amrutam_test`. The leftover rows in the dev database weren't deleted; it can be cleaned with `prisma migrate reset` whenever you like.

### 3.2 New findings not in the audit
- `PAYMENT_PROVIDER` is validated in `environment.ts` but never used (caught by the QA-35 test). Added to QA-35's scope.
- `tests/integration/search-and-admin.integration.test.ts` creates its admin through `POST /auth/register` with `role: ADMIN`, so it **depends on bug QA-02**. It must switch to the factory when QA-02 is fixed in Phase 2.

### 3.3 Bugs confirmed at runtime for the first time
These were static findings in the audit. They are now reproduced against a real database:
- **QA-49:** rebooking a slot freed by a cancellation returns `409`.
- **QA-24:** 10 parallel overlapping slot creations → **5** slots created.
- **QA-10c:** 20 parallel recovery logins with one code → **16–20** succeed (the code is single-use only on paper).
- **QA-53:** 25 doctors with equal sort keys, paged 5 at a time → one doctor appears twice and one never appears.
- **QA-47b:** the seed script fails on its second run with `P2002` on `bookingReference`.
