# Backend Remediation Plan: QA-01 to QA-53

**Source audit:** `backend_discovery_and_uiux_audit.md` (re-verified 2026-12-19, 53 findings: 7 Critical, 20 High, 18 Medium, 8 Low)
**Goal:** Fix every backend bug in the audit, one at a time. Each fix is proven by a regression test written first, then by unit, integration and end-to-end tests. The code must be production grade and handle the edge cases listed for each fix.
**Scope (updated 2026-12-19):** All 53 bugs (Phases 1–7) **and** every "missing capability" in the audit (Phases 8–13). Nothing is deployed yet, so breaking API and schema changes are allowed and **no backwards-compatibility shims** are built (no old webhook signature format, no v1 prescription signatures; the seed is re-signed).
**Environment:** Docker is available. Local verification runs against the compose stack (Postgres 5434, Redis 6380, plus Mailpit, MinIO and LiveKit added in Phase 8).

---

## 1. How Every Fix Is Done (Definition of Done)

Each QA item follows the same loop. A fix isn't done until every box is ticked.

1. **Reproduce first.** Write a failing test that shows the bug exactly as the audit describes it (for example, "an mfaTicket used as a Bearer token returns 200"). Run it and confirm it fails for the right reason.
2. **Fix.** Make the smallest correct change at the right layer (schema → repository → service → controller → route). Don't add workarounds in controllers.
3. **Edge cases.** Add a test for every edge case listed for that item in Section 4. Boundary values, concurrency, wrong role, wrong owner, missing or expired data, and replays are tested explicitly, not assumed.
4. **Test levels:**
   - **Unit** (`tests/unit/`): pure logic such as state machines, validators, signature builders, error mapping and DTO mappers. No DB.
   - **Integration** (`tests/integration/`): the real route through `app.inject()` against real PostgreSQL and Redis. This checks the HTTP status, the response body and the resulting DB state.
   - **Security** (`tests/security/`): every auth, BOLA (object-level access) and PII item gets a negative test (the attacker's request is refused).
   - **Concurrency:** every race-condition item gets a `Promise.allSettled` test with 10+ parallel requests, which checks the invariant in the DB afterwards.
   - **E2E** (`tests/e2e/`, new): the full journey tests in Section 5 must stay green after every phase.
5. **Quality gates:** these must all pass locally, then in CI: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run test:coverage` (thresholds in Section 6), and `docker build`.
6. **Migration safety** (when the schema changes): `prisma migrate reset` on an empty DB, plus `prisma migrate deploy` on a DB that already holds seed data. Any data migration must be idempotent (safe to run twice).
7. **Manual smoke:** start the app (`npm run dev`) and run the phase's smoke script (`scripts/smoke/phase-N.sh`, curl based) against it.
8. **Docs:** update `docs/api/openapi.json`, README and architecture docs where behaviour changed, and mark the QA item as fixed in the audit file.
9. **Commit:** one commit per QA item, `fix(<module>): <what> (QA-NN)`. The regression test lands in the same commit.

**Branching:** a `fix/remediation-phase-N` branch per phase, cut from `deploy`, and one PR per phase into `deploy`. The repo's existing promotion rules (`deploy → staging → main`) then apply.

---

## 2. Phase 0: Baseline and Test Infrastructure (no bug fixes)

Bug fixes are only as trustworthy as the tests behind them, so this comes first.

| Step | Work | Verified by |
| :--- | :--- | :--- |
| 0.1 | Start `docker compose up -d postgres redis`, create `amrutam_test`, run `prisma migrate deploy` and the full suite. **Record the baseline**: which tests pass today and the coverage numbers. | Baseline report saved to `docs/remediation/baseline.md` |
| 0.1b | Fix the broken tooling the baseline found: `npm run lint` fails (ESLint 9 needs `eslint.config.js`, and `--ext` was removed), and Prettier fails on CRLF working copies. Add `eslint.config.js` (typescript-eslint flat config), `.gitattributes` (`* text=auto eol=lf`), and a lint step in CI. | `npm run lint` and `format:check` pass locally and in CI |
| 0.2 | Add `tests/helpers/`: data factories (`createPatient`, `createDoctor({verified})`, `createSlot`, `createBooking`), `authHeader(user)`, `signedWebhook(...)`, and a per-test-file DB cleanup that deletes only the rows that file created. Tests must be able to run in parallel. | The regression suite (0.5) is built entirely on the helpers and runs in parallel. Existing integration tests are moved onto the helpers in the phase that touches their module. |
| 0.3 | Add a `tests/e2e/` suite with an empty journey skeleton (Section 5), plus a `test:e2e` CI step. | The CI job runs it |
| 0.4 | Add `scripts/smoke/` and a `tests/helpers/probe` harness (the `app.inject` probe used during the audit), so status codes can be checked without a DB. | Script runs |
| 0.5 | Mark each known bug with `knownBug(...)` (`it.fails`) regression tests that assert the **correct** behaviour. Each phase flips them to `it(...)`. This keeps CI green while making the bug list executable. `SHOW_KNOWN_BUGS=1` runs them as normal tests, to confirm each fails for the right reason. Race-condition tests run several rounds so the expected failure is deterministic. | 70 tests covering 52 of 53 bugs (QA-26 gets its test with the fix), listed in `docs/remediation/tracker.md` |

**Exit gate:** a green baseline, the helpers merged, and all 53 regression tests present and failing as expected.

---

## 3. Phase Order and Why

Phases are ordered by dependency. Each phase builds on the guarantees of the one before it.

| Phase | Theme | QA items | Why this order |
| :---: | :--- | :--- | :--- |
| 1 | Error handling and input validation | 04, 27, 28, 29, 30, 31, 32 (dates), 43, 45 | Every later test asserts `400` or `404`. Today those come back as `500`, so this has to be fixed first. |
| 2 | Authentication and identity | 01, 02, 09, 10, 11, 12, 13, 40, 51 | The biggest risk (MFA bypass, admin self-registration). Later phases rely on trustworthy `request.user`. |
| 3 | Booking, slot and consultation integrity | 49, 03, 07, 18, 19, 15, 16, 17, 20, 24, 25, 26, 46, 50 | Core money and inventory invariants. Payments (Phase 4) build on the cancellation service from this phase. |
| 4 | Payments and webhook | 05, 06, 21, 22, 38, 41, 08 (status endpoint and sandbox only) | Depends on the booking state machine from Phase 3. |
| 5 | PHI, PII and data exposure | 14, 23, 32 (email), 36, 37, 39, 47 (audit sanitize) | Response schemas and DTOs. Easier once validation is route-schema based (Phase 1). |
| 6 | Search, availability and admin | 32 (rest), 33, 34, 35, 42, 52, 53 | Read paths. Cache invalidation needs the mutation points from Phases 3–5 to be final. |
| 7 | Observability, docs and tooling | 44, 47 (seed), 48 | Generating the OpenAPI doc only makes sense once all route schemas exist. |
| 8 | Platform foundations for the gaps | Job queue, email, SMS, file storage, PDF, error tracking adapters | Every gap feature below needs at least one of these. |
| 9 | Identity and self-verification | Email verification, forgot/reset/change password, patient profile CRUD, doctor credential verification and badge, admin user management | The verification rules from decision D1 decide who may book and who is listed. |
| 10 | Scheduling | Weekly schedule templates, rescheduling, booking-by-reference, specialties catalogue, next-available slot on search cards | Builds on Phase 3's booking invariants. |
| 11 | Consultation delivery | Video/audio room tokens (LiveKit), real-time chat, attachments, pre-visit intake, longitudinal patient history | Needs storage (Phase 8) and the cleaned consultation lifecycle. |
| 12 | Clinical, payments and money | Patient prescription list, Rx PDF, amendments/versioning, formulary autocomplete, Razorpay adapter, invoices/receipts, transaction and payout history, refund/dispute controls | Needs PDF, storage and the Phase 4 payment state machine. |
| 13 | Engagement and admin insight | Ratings and reviews, notifications (reminders, receipts), revenue time series, audit-log export, doctor earnings dashboard | Last, because they read data the other phases produce. |

Phases 8–13 are specified in [Section 4b](#4b-audit-gap-features-phases-813).

---

## 4. Phase-by-Phase Fix Specifications

### Phase 1: Error handling and input validation

**Design**
- Adopt **`fastify-type-provider-zod`** (already installed, never wired up). Register its `validatorCompiler` and `serializerCompiler`, and give every route a `schema: { params, querystring, body }`. Controllers stop calling `.parse()` by hand. This fixes the 500s at the source and later feeds OpenAPI (QA-44).
- Rewrite `error-handler.ts` as an ordered mapper:
  1. `AppError` (unchanged)
  2. Fastify validation errors and any stray `ZodError` → `400 REQUEST_VALIDATION_FAILED` with `errors: [{ path, message, code }]`
  3. `FastifyError` with a 4xx `statusCode` (bad JSON `400`, `413`, `415`, rate-limit `429`) → the same status in RFC 7807 shape, plus a `Retry-After` header for 429
  4. Prisma errors: `P2002` → 409, `P2025` → 404, `P2000`/`P2020`/`P2023` → 400. `PrismaClientValidationError` stays a **500** (decided during implementation): with route schemas in place it means our code built a bad query, which is a bug to alert on, not a client mistake to hide as a 400
  5. Everything else → 500, with the message hidden outside `development` (the current code also exposes it under `test`)
- Add `app.setNotFoundHandler` that returns the RFC 7807 404 shape.
- Route Fastify's router-level errors (`FST_ERR_MAX_PARAM_LENGTH` → 414, `FST_ERR_BAD_URL` → 400) through the same handler with the `frameworkErrors` option; by default they bypass `setErrorHandler`. Found by the fuzz test.
- Reuse a caller's `x-correlation-id` only if it matches `^[A-Za-z0-9._:-]{1,128}$`; otherwise generate one (it is echoed in a header and written to logs).
- `createApp` records every route in `app.routeTable` (an `onRoute` hook), which the fuzz test iterates.
- Add shared schema helpers in `src/shared/validation/schemas.ts`:
  - `uuid(label)`, `idParams`, `consultationIdParams`
  - `isoDate` (a strict calendar date: it rejects `2026-02-31` by round-tripping the parsed date)
  - `isoDateTime` (date-time with `Z` or a numeric offset)
  - `phone` (strict E.164: `+` and up to 15 digits, so at most 16 characters; fits the `VarChar(20)` column)
  - `money` (> 0, ≤ 99,999,999.99, at most 2 decimal places)
  - `text(min, max)` (trimmed), `email` (trimmed and lower-cased)
  - `newPassword` (8 characters to 72 bytes, because bcrypt truncates after 72, plus strength rules) and `existingPassword` (bounded at 1024 for login)
  - `pagination(maxLimit, defaultLimit)`

| QA | Fix | Edge cases that must be tested |
| :--- | :--- | :--- |
| 04 | Error mapper above | Invalid body → 400 with field paths; `{bad` → 400; rate limit → 429 with `Retry-After`; empty body with JSON content-type → 400; oversized body → 413; an unknown error → 500 with the message hidden in production |
| 27 | `uuidParam` on every `/:id` and `/:consultationId` route | `abc` → 400, an empty segment → 400, a > 100-char segment → 414, an uppercase UUID (accepted), a valid but missing UUID → 404 not 500 |
| 28 | `status: z.nativeEnum(ConsultationStatus)` | Invalid value → 400; each valid value filters correctly; lowercase value → 400 |
| 29 | `phone` helper | 15 digits (accepted), 16 digits → 400, letters → 400, no `+` → 400, missing (allowed) |
| 30 | `money` helper on create and update | `99999999.99` accepted, `100000000` → 400, `0.001` → 400, negative → 400 |
| 31 | `isoDate` on bulk slots (dates only; the timezone fix is in Phase 6) | `2026-02-31` → 400, `2026-13-01` → 400, `2028-02-29` accepted (leap year), `2026-02-29` → 400 |
| 32 (dates) | `isoDate` on search `availableDate` | Same as 31; a past date returns an empty result, not an error |
| 43 | Not-found handler, plus canonical (sorted-key) JSON for the idempotency hash | Unknown route → RFC 7807 404; the same body with a different key order counts as the same request |
| 45 | `trimmedString`, `password`, and `.max()` bounds on medication fields and `instructions` | `"  a@b.com "` is normalised; a 73-byte password → 400; a 10k-character medication name → 400; a 50-item medications list (pick a cap, e.g. 30) → 400 |

**Phase exit:** no route returns 500 for any client-caused input. This is proven by a **fuzz-style integration test** that sends malformed params, queries and bodies to every route in the route table and asserts the status is always below 500.

---

### Phase 2: Authentication and identity

**Design**
- **Token types:** every JWT gets a `typ` claim (`access`, `refresh` or `mfa_challenge`) and an `aud`. MFA tickets are signed with a **separate** `JWT_MFA_SECRET`. `authenticateToken` only accepts `typ === "access"`. MFA login only accepts `typ === "mfa_challenge"`.
- **User-state check on every request:** `authenticateToken` loads `{ isActive, tokenVersion, role }` for the token's user. This is cached in Redis for 30 s and invalidated whenever the user changes. A request is refused (401) if the user is missing, inactive, or `tokenVersion` doesn't match. The role comes from the DB, not the token, so changing a user's role takes effect immediately.
- **Refresh token rotation:** add a new `refresh_tokens` table (`id`, `userId`, `familyId`, `tokenHash`, `expiresAt`, `revokedAt`, `replacedById`). Each refresh issues a new token and revokes the old one. **If a revoked token is used again, the whole family is revoked** (a sign the token was stolen). Add `POST /auth/logout` and `POST /auth/logout-all`; logout-all bumps `tokenVersion`.
- **MFA lifecycle:** a new `mfaPendingSecret` column. `/mfa/setup` writes only the pending secret. `/mfa/verify` moves pending → active and generates recovery codes. If MFA is already on, setup requires a current TOTP. Add `POST /auth/mfa/disable`, which requires a password and a TOTP; the repository method for this already exists but has no route.
- **Recovery codes:** stored as SHA-256 hashes. A code is used up atomically with a single conditional SQL `UPDATE ... SET codes = array_remove(codes, $hash) WHERE id = $id AND $hash = ANY(codes)`. If 0 rows change, the code was invalid or already used. A data migration hashes the codes that already exist.
- **Rate limits:** an auth-specific per-route limit using `AUTH_RATE_LIMIT_MAX_PER_MINUTE`, keyed by IP and email. Wrong MFA codes are counted per ticket in Redis; after 5 failures the ticket is burned and the user must log in again. Wrong MFA codes also count toward the account lockout.

| QA | Fix | Edge cases that must be tested |
| :--- | :--- | :--- |
| 01 | `typ` claim, separate MFA secret, middleware check | Ticket used as Bearer → 401 on every protected route; an access token used as an MFA ticket → 401; an expired ticket → 401; a ticket signed with the access secret → 401 |
| 02 | Public register only allows `PATIENT` and `DOCTOR` (decision D1) | `role: ADMIN` → 400; no role → PATIENT; admins are created only by the seed script or a CLI tool |
| 09 | `isActive` checked in login, MFA login, recovery login, refresh and the middleware | Deactivate while logged in → the next request is 401 within the cache TTL (test with the cache bypassed); an inactive user's login → 403 with a generic message |
| 10 | Ticket `typ` check, lockout check, hashed codes, atomic use | Two parallel requests with the same code → exactly one succeeds; a used code → 401; lowercase or spaced input still matches; a locked account → 403 |
| 11 | Pending-secret flow | An abandoned setup leaves the old MFA working; setup while enabled without a TOTP → 403; verify with no pending secret → 400; new recovery codes replace the old ones only after verify |
| 12 | When `lockedUntil` has passed, reset the counter before evaluating | 5 failures → locked; after expiry, 1 failure → attempts = 1 and not locked; a success resets it to 0 |
| 13 | Per-route auth limit and MFA attempt counter | Request #11/min to `/auth/login` → 429 RFC 7807; the 6th wrong TOTP on a ticket → ticket burned; the limit applies per IP and per email |
| 40 | Rotation and reuse detection; only JWT errors become 401, DB errors become 500 | Reusing an old refresh token → 401 and the whole family revoked; refresh after logout → 401; DB down → 500/503, not 401 |
| 51 | User-state check, plus `mfaVerified` enforcement for ADMIN (decision D2) | An admin without MFA → 403 `MFA_REQUIRED` on `/admin/*`; a deleted user's token → 401 |

**Phase exit:** the full security suite passes, and the auth E2E journey (register → enable MFA → log out → MFA login → recovery login → refresh rotation → reuse detection) is green.

**As built (2026-12-20)**
- Refresh tokens are **opaque** 256-bit random strings, not JWTs; only their SHA-256 digest is stored, so `JWT_REFRESH_SECRET` is gone. `JWT_REFRESH_EXPIRY` stays and must be a duration like `7d`.
- Every refresh token row carries `mfaVerified`, so rotation keeps an admin session MFA-verified.
- Two concurrent refreshes with the same token: exactly one wins and the family is revoked, the strict reading of reuse detection.
- MFA tickets are **single-use** (Redis `SET NX`) in addition to the 5-failure burn. If Redis is down, MFA login fails closed with `503 SERVICE_UNAVAILABLE`.
- The failed-attempt counter is a single row-local `UPDATE`, so parallel guesses are never lost. Wrong TOTP and recovery codes count toward it. The counter resets only after the full login succeeds, so MFA failures accumulate across tickets.
- `/mfa/verify` returns the recovery codes (10 codes, `XXXXX-XXXXX`, Crockford base32) and a new MFA-verified session, so an admin can enrol and continue without logging in again.
- Admin MFA is enforced in `authenticateToken`. Routes that an unverified admin may use (`me`, `mfa/setup`, `mfa/verify`, `logout-all`) opt in with `config.allowAdminWithoutMfa`.
- The per-email login limit uses `fastify.createRateLimit` keyed on the validated (normalised) email. Both limits return `429 RATE_LIMIT_EXCEEDED`.
- The auth-state cache TTL is `AUTH_STATE_CACHE_TTL_SEC` (default 30, 0 disables it). Only `logout-all` changes cached fields so far; Phase 9 admin user management must call `invalidateAuthState` too.

---

### Phase 3: Booking, slot and consultation integrity

**Design**
- **QA-49 schema fix (Prisma can express all of this):** remove `@unique` from `Consultation.slotId` (it becomes a plain FK plus an index). Add `activeSlotId String? @unique`, which is set to `slotId` while the booking is active and cleared to `NULL` on cancellation (Postgres allows many NULLs under a unique index). This keeps a **DB-level guarantee of at most one active booking per slot** while allowing cancelled history. `AvailabilitySlot.consultation` becomes `consultations Consultation[]`. A data migration backfills `activeSlotId` for every consultation that isn't `CANCELLED`.
- **One cancellation service** (`ConsultationLifecycleService.cancel`) used by both `POST /bookings/:id/cancel` and `PATCH /consultations/:id/status`. Inside one transaction it:
  1. locks the consultation, slot and payment with `SELECT ... FOR UPDATE`
  2. checks the transition is allowed
  3. sets `cancelledBy`, `cancellationReason` and `activeSlotId = NULL`
  4. frees the slot if it's in the future
  5. moves the payment `SUCCESS → REFUND_PENDING` (decision D4)
  6. writes the audit log
- **Explicit state machine** in `src/modules/consultations/state-machine.ts`, a pure module that is fully unit tested:
  - `PENDING_PAYMENT → SCHEDULED` happens **only** through the payment webhook. The manual PATCH can't do it (an admin override needs `reason` plus an audit entry; decision D3).
  - `NO_SHOW` and `COMPLETED` are terminal.
  - Patients can cancel `PENDING_PAYMENT` and `SCHEDULED`. Doctors and admins can also cancel `IN_PROGRESS`.
- **Retrying serialization errors:** check the Prisma error *code* (`P2034`, and `P2010` with `40001` or `40P01`) instead of matching message text. Retry up to 3 times with jittered backoff, then return 409.
- **Concurrent slot creation:** take `pg_advisory_xact_lock(hashtext(doctorId))` inside the create and bulk-create transaction, so the overlap check and the insert can't be interleaved.
- **Unpaid booking expiry:** add `PAYMENT_HOLD_MINUTES` (default 15) and `Consultation.paymentDueAt`. The reaper is a function `expireUnpaidBookings(now)`. Phase 3 runs it every minute in-process, guarded by `pg_try_advisory_lock` so only one replica runs it. Phase 8 moves it onto the BullMQ repeatable-job scheduler without changing the function. It cancels expired `PENDING_PAYMENT` bookings through the cancellation service. Booking also expires stale holds on that slot first, so the system stays correct even if the reaper is down.

| QA | Fix | Edge cases that must be tested |
| :--- | :--- | :--- |
| 49 | `activeSlotId` design above plus migration | Cancel → rebook succeeds; cancel → rebook → cancel → rebook (3 history rows, 1 active); 10 parallel bookings on a freed slot → exactly 1 succeeds; the backfill migration is idempotent |
| 03 | Resolve `Doctor.id` from `userId`; `requireRoles([PATIENT, DOCTOR])`; admins use the new `/admin/bookings` (Phase 6) | A doctor with no profile → 404 `DOCTOR_PROFILE_REQUIRED`; a doctor sees only their own bookings; pagination and status filter work; an admin → 403 on this route |
| 07 | Status PATCH to `CANCELLED` goes through the cancellation service (and requires `cancellationReason`) | The slot is freed and the payment set to refund pending, exactly as in the bookings cancel test; a past slot isn't freed |
| 18 | `PENDING_PAYMENT → SCHEDULED` removed from the manual transitions | Doctor → 409; admin without `overrideReason` → 409; admin override → 200 plus an audit entry |
| 19 | Lock rows; follow the state-machine cancel rules | Cancelling `NO_SHOW`, `COMPLETED` or `CANCELLED` → 409; a patient cancelling `IN_PROGRESS` → 409; cancel racing with a payment webhook → a consistent final state (concurrency test) |
| 15 | Reject booking if the doctor is unverified; unverified doctors' slots are hidden from the public (decision D5) | Booking an unverified doctor's slot → 409 `DOCTOR_NOT_VERIFIED`; un-verifying a doctor with existing bookings keeps those bookings |
| 16 | `IdempotencyRecord` unique on `(userId, key)`; the stored hash includes `userId` | User B with user A's key and body → a new booking, not A's response |
| 17 | **Reserve first:** insert an `IN_PROGRESS` record before running the handler (the unique constraint means only one request wins). A concurrent duplicate gets `409 IDEMPOTENCY_IN_PROGRESS`. On failure the record is deleted so the client can retry. The payment idempotency key is derived from the consultation id, not the client key. | 10 parallel identical requests → 1 booking, the others get a replay or 409; the same key after 24 h → a new booking without a P2002; a handler failure → the key can be reused |
| 20 | Hold expiry and reaper | An expired hold → cancelled and the slot freed; the reaper running on 2 instances processes each booking once; a booking paid just before expiry is **not** cancelled (lock plus status check) |
| 24 | Advisory lock around check and insert | 10 parallel overlapping creates → exactly 1 succeeds |
| 25 | `cancelSlot` locks the slot row and refuses `BOOKED` and `HELD` | Slot cancel racing with a booking → either the booking wins (cancel → 409) or the cancel wins (booking → 409), never both |
| 26 | Retry based on error codes | Unit test the classifier with fake Prisma errors (`P2034`, `P2010`+`40001`, `P2002`, others); the integration concurrency test shows no 500s |
| 46 | `crypto.randomBytes` → 8-character Crockford base32, retry on P2002 (max 3) | The format regex always matches; a forced collision (mocked generator) → retry succeeds |
| 50 | An exact `CANCELLED` duplicate is reactivated instead of inserted; bulk reports `{ created, reactivated, skipped }` | Cancel a slot → recreate the same time → 201 and the same row reactivated; bulk over a mix of slots → correct counts |

**Phase exit:** the concurrency suite runs 3 times in a row without flaking, plus the booking E2E journey (book → expire → rebook; book → cancel → rebook).

**As built (2026-12-20)**
- **Lock order is slot → consultation → payment everywhere** (booking, cancellation, slot cancellation, expiry), so these paths never deadlock each other. Booking runs at Read Committed with the slot row locked `FOR UPDATE`; concurrent bookings of one slot queue on that lock. The unique `activeSlotId` stays as the database-level backstop.
- **Availability is decided by the active booking, not the slot flag.** A slot with no active booking is bookable unless it is `CANCELLED` or `HELD` with a live `heldUntil`. Booking cancels an expired unpaid hold on that slot first (as `SYSTEM`, audited `CONSULTATION_PAYMENT_HOLD_EXPIRED`). Errors: `409 SLOT_UNAVAILABLE`, `409 DOCTOR_NOT_VERIFIED`, `400` for a past slot.
- **Expiry job:** `expireUnpaidBookings(now, { onlyIds? })` handles each booking in its own short transaction that takes the slot lock with `SKIP LOCKED` and re-checks the booking under its own lock. **This replaces the planned `pg_try_advisory_lock` guard.** Any number of replicas can run it, and each booking is still expired exactly once (tested with two parallel runs), while a slot in use by a booking or payment is simply left for the next run. It runs every `BOOKING_MAINTENANCE_INTERVAL_SEC` (default 60, 0 disables it), never overlapping itself, and also purges expired idempotency records. A hold with no `paymentDueAt` (pre-migration rows) expires at `createdAt + PAYMENT_HOLD_MINUTES`.
- **Cancellation** (`ConsultationLifecycleService`) sets `cancelledBy` (null for the system), the reason, `activeSlotId = NULL` and `paymentDueAt = NULL`. It frees a future `BOOKED`/`HELD` slot and moves a `SUCCESS` payment to `REFUND_PENDING`; an unpaid payment is left as it is for Phase 4. The audit records `previousStatus`, `slotFreed` and `refundPending`.
- **Manual status changes** are a compare-and-set on the status that was read, so two parallel changes give one `200` and one `409 CONCURRENCY_CONFLICT`. An admin override `PENDING_PAYMENT → SCHEDULED` clears `paymentDueAt` and is audited as `CONSULTATION_PAYMENT_OVERRIDDEN` with the reason. State errors are `409 INVALID_STATE_TRANSITION`.
- **Idempotency:** records are unique on `(userId, key)`. The reservation is an `INSERT … ON CONFLICT DO NOTHING`, so a replay is not logged as a database error. A global `onSend` hook stores a 2xx response or deletes the reservation on any other status. A reservation older than 60 s is treated as abandoned and taken over. Keys must be 1–255 visible ASCII characters (`400` otherwise). Payment keys are `pay_<consultationId>`. The migration drops the old, unscoped records.
- **Database overload:** P2024 (pool timeout) and P2028 (transaction could not start, or timed out and rolled back) are retried with the serialization errors. If retries run out, the answer is `503 SERVICE_UNAVAILABLE` with `Retry-After: 1`, not `500`. Every interactive transaction now has explicit limits (`maxWait` 5 s, `timeout` 10 s; Prisma defaults are 2 s and 5 s). This was found when a coverage run on a saturated machine turned a 2 s connection wait into a `500`.
- **Availability:** `DOCTOR_PROFILE_REQUIRED` (404) replaces `NOT_FOUND` when the caller has no doctor profile. Bulk creation returns `{ created, reactivated, skipped, slots }` and answers `409` when every window overlaps (previously `400`). Cancelling an already cancelled slot is a no-op `200`, and a slot with an active booking cannot be cancelled even if its flag is out of step. The public list shows only verified doctors' slots.
- **Migration** `20261220090000_booking_integrity`: the backfills were checked on planted rows (an active booking gets `activeSlotId`, a cancelled one does not, and an unpaid one gets `paymentDueAt = createdAt + 15 min`). A second run updates 0 rows.
- **Deferred:** "cancel racing a payment webhook" is Phase 4 (QA-06: the webhook must not resurrect a cancelled booking). J2 (cancel → refund → rebook) needs Phase 4 refunds; J3 (abandoned payment) is green.

---

### Phase 4: Payments and webhook

**Design**
- **Verify the raw body:** add a content-type parser scoped to the webhook plugin that keeps the raw `Buffer`. The HMAC is computed over those exact bytes, and the payload is parsed and validated afterwards.
- **Timestamp in the signature** (decision D6): the header becomes `x-amrutam-signature: t=<unix>,v1=<hex>` over `${t}.${rawBody}`, with a ±5 min tolerance to stop replays. The old format is dropped (nothing is deployed). When the Razorpay adapter lands (Phase 12), its own `X-Razorpay-Signature` check is a separate provider-specific verifier behind the same webhook pipeline.
- **Event dedup:** a new `payment_webhook_events` table with `eventId` unique. Insert it first in the transaction; on a conflict return `IDEMPOTENT_IGNORE`.
- **Payment state machine:** `INITIATED → PENDING → SUCCESS | FAILED`, `FAILED → SUCCESS` (retry), `SUCCESS → REFUND_PENDING → REFUNDED`. Anything else is ignored and audited as `OUT_OF_ORDER`. The payment and consultation rows are locked with `FOR UPDATE`.
- **Amount check:** compare with Decimal at 2 dp (`Prisma.Decimal.equals`) and require the currency to match. A mismatch → payment `FAILED` with reason `AMOUNT_MISMATCH`, audited, and the consultation is **not** scheduled.

| QA | Fix | Edge cases that must be tested |
| :--- | :--- | :--- |
| 05 | Zod validation on the webhook payload, plus the amount and currency check | A missing `data` → 400 (signed); `amount: 1` → payment FAILED/AMOUNT_MISMATCH; `500.001` → 400; a currency mismatch → rejected; an unknown event → 200 `EVENT_UNHANDLED` |
| 06 | `succeeded` only schedules a consultation that is `PENDING_PAYMENT`. On a cancelled booking → payment `SUCCESS` and then immediately `REFUND_PENDING`, audited, with no change to the consultation | Late success after cancel → consultation still `CANCELLED`, payment refund pending; late success after expiry → same |
| 21 | Transitions follow the state machine | `failed` after `SUCCESS` → ignored and audited; `succeeded` after `FAILED` → SUCCESS (retry works) |
| 22 | Raw-body HMAC | Same JSON with different whitespace or key order → the signature still verifies over the bytes actually sent; a single-byte tamper → 401; an old timestamp → 401 |
| 38 | `ForbiddenError` (403); move the payment to `PENDING` when initiated | Another patient → 403; a doctor or admin → 403; a booking that isn't `PENDING_PAYMENT` → 409; initiating twice → the same intent (idempotent) |
| 41 | Handle `refund.processed` (`REFUND_PENDING → REFUNDED`) and dedupe on `eventId` | The same `eventId` twice → the second is ignored; refunding a payment that isn't refund-pending → ignored and audited |
| 08 (partial) | Add `GET /payments/consultation/:consultationId` (owner, assigned doctor, admin) and a **sandbox** `POST /payments/sandbox/:paymentId/complete` that signs and sends a webhook internally. It is only registered when `PAYMENT_PROVIDER=mock` and `NODE_ENV !== production`. | The sandbox route doesn't exist in production (route-table test); polling returns the current status; BOLA → 403 |

**Phase exit:** the payment E2E journey (book → initiate → sandbox success → scheduled; failure → retry → success; cancel after pay → refund pending → refund processed) passes, and a webhook replay test passes.

**As built (2026-12-20)**
- **Webhook pipeline:** the webhook route lives in its own Fastify context whose only body parser keeps the raw `Buffer` (64 KiB limit). The order is fixed: check the signature over the raw bytes (`401`), then require `application/json` (`415`), then parse (`400 MALFORMED_JSON_BODY`), then validate (`400 REQUEST_VALIDATION_FAILED`). An unsigned request therefore learns nothing about the body rules.
- **Signature:** `x-amrutam-signature: t=<unix>,v1=<hex>` over `.` plus the raw body. Several `v1` entries are accepted, so the secret can be rotated without downtime. The tolerance is `PAYMENT_WEBHOOK_TOLERANCE_SEC` (default 300) in both directions.
- **Dedup and ordering:** `payment_webhook_events` (unique `eventId`, with `eventType`, `paymentId` and `outcome`). The row is inserted with `ON CONFLICT DO NOTHING` as the first statement of the transaction, so concurrent copies of one event produce a single effect (tested with 5 at once). The transaction then locks slot → consultation → payment, the Phase 3 order, so a cancellation racing a success webhook is serialised and always ends `CANCELLED` with a refund pending.
- **Effects** come from a pure `decideWebhookEffect` (exhaustively unit tested). Outcomes: `PAYMENT_SUCCESS`, `PAYMENT_FAILED`, `REFUND_PENDING` (paid after cancellation or expiry), `REFUND_PROCESSED`, `IDEMPOTENT_IGNORE` (same event, or the same effect already applied), `OUT_OF_ORDER`, `AMOUNT_MISMATCH`, `DUPLICATE_TRANSACTION` (the provider transaction id already belongs to another payment), `EVENT_UNHANDLED` and `PAYMENT_NOT_FOUND`. All of these are `200`, so the provider stops retrying, and every abnormal one is audited. A payment that arrives after the hold passed but before the expiry job ran still confirms the booking.
- **Payment state machine:** `FAILED → PENDING` (re-initiate) and `FAILED → SUCCESS` are retries. `refund.processed` must match the amount. Payment metadata keeps `failureReason`, `refundTransactionId` and the last event.
- **Initiate** is for patients only (`403` for anyone else). It refuses a booking whose hold has expired (`409 PAYMENT_HOLD_EXPIRED`) or that isn't unpaid (`409 INVALID_STATE_TRANSITION`). It moves the payment to `PENDING` with a compare-and-set, so parallel calls return one intent and write one audit entry. The response has `amount` as a 2-dp string, `payBy`, and, outside production, `sandboxCompleteUrl`. The fake `checkoutUrl` is gone.
- **Status:** `GET /payments/consultation/:consultationId` for the patient, the assigned doctor or an admin.
- **Sandbox:** `POST /payments/sandbox/:paymentId/complete` with `{ outcome: success | failure | refund }`, for the payer or an admin. It signs the event and sends it through the real webhook route. The route is registered only when `PAYMENT_PROVIDER=mock` and `NODE_ENV` is not `production` (route-table test).
- `PAYMENT_PROVIDER` is now an enum (only `mock` until Phase 12), so a typo fails at start-up instead of silently using the mock.
- **Not yet:** calling a real provider for refunds (`REFUND_PENDING` is completed by the provider's `refund.processed`, or by the sandbox); real checkout (Phase 12); a retention policy for `payment_webhook_events` (Phase 8 jobs). The webhook is under the global per-IP rate limit; a provider allow-list belongs with the real adapter.

---

### Phase 5: PHI, PII and data exposure

**Design**
- **Response schemas on every route** (through the Zod serializer). The serializer **removes** fields that aren't declared, so a later code change can't leak a field by accident. A shared set of DTOs (`PublicDoctorDto`, `ConsultationDto`, `PrescriptionDto`, and so on) defines what each role is allowed to see.
- **Notes encryption:** `Consultation.notes` is encrypted with the same AES-256-GCM helper. A one-off, idempotent data migration script (`scripts/migrations/encrypt-consultation-notes.ts`) skips values already in `iv:tag:ct` form and runs in batches of 500.
- **Prescription signature v2:** a canonical JSON payload of `{v:2, doctorId, licenseNumber, consultationId, diagnosis, medications, advice, version}` signed with a **dedicated** `PRESCRIPTION_SIGNING_KEY` (not the encryption key). A new `signatureVersion` column. There's no v1 support: the seed is re-signed with v2. Reads return `signatureValid: boolean`.
- **Deep sanitising:** log redaction and audit sanitising walk nested objects and arrays (capped at a set depth), and the redaction list gains `advice`, `notes` and `mfaTicket`.

| QA | Fix | Edge cases that must be tested |
| :--- | :--- | :--- |
| 14 | `PublicDoctorDto` (name, specialties, experience, fee, rating, bio, verified only); unverified doctors → 404 for the public | The response has no `email`, `phone`, `address`, `dateOfBirth` or `emergencyContact` (assert the exact key set); an unverified doctor's own `/me/profile` still works; an admin can view unverified doctors through `/admin/doctors/:id` |
| 23 | Remove `prescription` from consultation and booking responses; add `hasPrescription: boolean` | Assert no ciphertext pattern (`/^[0-9a-f]{24}:[0-9a-f]{32}:/`) appears anywhere in any response body (a recursive scan helper) |
| 32 (email) | Search results use `PublicDoctorDto` | No `email` key |
| 36 | Audit `PRESCRIPTION_VIEWED`, `CONSULTATION_VIEWED`, `DOCTOR_PROFILE_UPDATED` (with the list of changed fields), `AVAILABILITY_SLOT_CANCELLED`, `PAYMENT_INITIATED` | Each action writes exactly one audit row with actor, resource and correlation id; a **denied** access (403) is also audited as FAILURE |
| 37 | Signature v2, verify on read, return `version` from POST | Tampering with the ciphertext → decrypt fails → 500 is **not** acceptable: it must return 409 `PRESCRIPTION_INTEGRITY_FAILURE` and be audited; the re-signed seed record verifies; changing `advice` → `signatureValid: false` |
| 39 | Encrypt notes; add `PATCH /consultations/:id/notes` (assigned doctor only, not on terminal states except `COMPLETED` within 24 h; decision D7) | Raw DB value is ciphertext; API returns plaintext to the doctor, patient and admin; another doctor → 403; migration idempotency (run it twice) |
| 47 (audit) | Recursive sanitiser | `{a:{password:"x"}}` → redacted; arrays of objects; circular reference doesn't crash |

**Phase exit:** a **PII/PHI leak scanner** integration test calls every GET route as every role and asserts that no forbidden key or ciphertext pattern appears in a response unless that role is allowed to see it.

**As built (2026-12-20)**
- **Response schemas on every API route.** Each route declares its success reply (`src/shared/http/response-schemas.ts`: `success()`, `paginated()`, `dateTime`, `decimalString`, `noContent`). The Zod serializer strips undeclared keys and turns a reply that does not fit into a `500`, so a new column or `include` cannot leak. The route table records the declared status codes, and an integration test fails if any `/api/v1` route lacks one (only the non-production sandbox relay is exempt). The OpenAPI document now carries the response bodies.
- **DTOs per audience:** `PublicDoctorDto` (name, specialties, experience, fee and rating as 2-dp strings, reviews, bio, verified), an own view (adds `userId`, `licenseNumber`, timestamps) and an admin view (adds the account `email`). `ConsultationDto` is the single booking/consultation shape: no internal columns (`activeSlotId`), `hasPrescription` instead of the prescription, the doctor as the public card, the patient as `{ id, firstName, lastName }`, and the slot and payment as summaries. Booking creation now returns the payment (created in the same statement). Search caches only public DTOs (`search:doctors:dto1:` keys, so pre-Phase-5 cache entries are never read).
- **Doctors:** an unverified doctor is a `404` on the public endpoint, the same as an unknown id. New `GET /admin/doctors/:id` returns any doctor with the email (the list arrives in Phase 6).
- **Notes:** a deliberate split from the plan. The patient's booking `notes` and the doctor's new `clinicalNotes` (+ `clinicalNotesUpdatedAt`) are separate columns, so writing one never overwrites the other. Both are AES-256-GCM ciphertext. `PATCH /consultations/:id/notes { clinicalNotes }` (1–5000 chars, strict body) is for the assigned doctor only: `IN_PROGRESS`, or `COMPLETED` within 24 h of `actualEndTime` (D7, pure `canEditClinicalNotes`); otherwise `409 CONSULTATION_NOTES_LOCKED`. The write is a compare-and-set on the status that allowed it. The status endpoint is now strict and rejects `notes` (`400`). A stored value that is not ciphertext or fails authentication is withheld (`null`) and logged, never served raw.
- **Notes data migration:** `scripts/migrations/encrypt-consultation-notes.ts [--batch-size=N]` (logic in `notes-migration.ts`) runs in batches of 500 with a cursor, skips values already encrypted, and updates each row with a compare-and-set on the values it read. Concurrent changes are counted as conflicts (exit code 2: run it again). Running it twice is a no-op, verified on the dev database and a freshly seeded one.
- **Prescription signature v2:** HMAC-SHA256 under the dedicated `PRESCRIPTION_SIGNING_KEY` over canonical JSON (keys sorted at every level) of `{v:2, doctorId, licenseNumber, consultationId, patientId, diagnosis, medications, advice, version}`. `patientId` was added to the planned payload, so a prescription cannot be re-pointed at another patient. The new `signatureVersion` column has no default: rows from before the migration are `1` and read as `signatureValid: false`. Reads return `version`, `signatureVersion` and `signatureValid`; the raw signature is no longer returned. A decryption failure is `409 PRESCRIPTION_INTEGRITY_FAILURE`, audited, with nothing partial served. A signature that does not verify is served flagged (`signatureValid: false`) plus a `PRESCRIPTION_SIGNATURE_INVALID` audit row. Two concurrent issues give one `201` and one `409`. The seed signs with v2 and encrypts its notes.
- **Secrets:** `PRESCRIPTION_SIGNING_KEY` (min 32) is new. Start-up refuses reuse among `JWT_ACCESS_SECRET`, `JWT_MFA_SECRET`, `MFA_ENCRYPTION_KEY`, `DATA_ENCRYPTION_KEY`, `PRESCRIPTION_SIGNING_KEY` and `PAYMENT_WEBHOOK_SECRET`. This exposed that every config used the same value for the MFA and data keys; the MFA key now differs in `.env.example`, `.env.test`, CI and docker-compose.
- **Audit (QA-36):** `CONSULTATION_VIEWED` on both read endpoints (`metadata.via`), `PRESCRIPTION_VIEWED` (with `signatureValid`), `CONSULTATION_NOTES_UPDATED` (length only, never content), and `DOCTOR_PROFILE_UPDATED` with `changedFields` (only fields whose value changed). A refused read or write is a `FAILURE` row. Doctor create, update and verify, and slot create, bulk and cancel, now record IP, user agent and correlation id.
- **Redaction (QA-47 audit part):** `redactSensitive` walks plain objects and arrays to depth 8 (`[TRUNCATED]` below), marks cycles `[CIRCULAR]`, and leaves non-plain objects (errors, dates, decimals) alone. Keys matching password/secret/token, or exact keys such as `mfaTicket`, `authorization`, `diagnosis`, `medications`, `advice`, `notes` and `clinicalNotes`, are redacted. It is used for audit metadata and as the logger's `formatters.log`, so every log line is redacted at any depth.
- **Leak scanner:** `pii-leak-scanner.integration.test.ts` calls every GET route as anonymous, patient, another patient, doctor and admin. It checks by key and by value: no ciphertext; no secret keys; personal fields only on the caller's own `/auth/me` (plus the email to admins on audit logs and admin doctor views); prescription content only on the prescription route; notes only on consultation views. An unlisted GET route fails the test. A deliberate leak (email in the public DTO) was caught on 11 route/role pairs before being reverted.
- **Not yet:** the admin doctor list and booking list (Phase 6); `totalRevenue` as a string in the service (Phase 6; the HTTP reply already serialises it as a 2-dp string); patient prescription history and amendments (Phase 12).


---

### Phase 6: Search, availability and admin

| QA | Fix | Edge cases that must be tested |
| :--- | :--- | :--- |
| 32 (rest) | Clamp `availableDate` to `max(dayStart, now)`; interpret the date in `tz` (a query param, default `Asia/Kolkata`); case-insensitive specialty search via a normalised `specialtiesNormalized String[]` column kept in sync in the repository (plus a backfill migration) | Today with slots only in the past → not matched; `"ayurveda"` matches `"Ayurveda"`; IST day boundaries are correct around midnight UTC |
| 31 (timezone) | Bulk slots take `timezone` (an IANA name, validated; default from config) and build times with `Intl`-based conversion (or `@js-temporal/polyfill`) | `Asia/Kolkata` 09:00–12:00 → 03:30–06:30Z; DST zone (`America/New_York`) on a transition day produces no duplicate or missing slot; invalid timezone → 400 |
| 33 | `GET /availability`: pagination (`limit` default 100, max 500), accepts a date or a datetime, the public default is `status=AVAILABLE` and `startDate=now`, and either `doctorId` or a date range is **required** | A query with neither → 400; an unverified doctor's slots aren't public; `meta.total` is correct |
| 34 | Cache **versioning**: the key becomes `search:v{n}:<hash>`; doctor create, update and verify plus every slot status change do `INCR search:version`. Redis failure → no caching (fail open) and a log line | Verify a doctor → the next search shows them immediately; book the last slot → `availableDate` search drops the doctor; Redis down → search still works |
| 35 | Wire `REDIS_KEY_PREFIX` (ioredis `keyPrefix`) and `CACHE_DEFAULT_TTL_SEC`; pass `DATABASE_POOL_MAX` as Prisma `connection_limit`; remove `DATABASE_POOL_MIN` (Prisma has no such setting) and document that; `AUTH_RATE_LIMIT_MAX_PER_MINUTE` is used from Phase 2 | An env unit test checks that every validated variable is actually used (a grep-based test) |
| 42 | `GET /admin/doctors?verified=&q=&page=&limit=`, `GET /admin/doctors/:id`, `GET /admin/bookings` (filters: status, doctorId, patientId, date range), `recentBookings` includes the doctor; audit logs gain `from`, `to` and `outcome` filters | Non-admin → 403; pagination bounds; date range `from > to` → 400 |
| 52 | `totalRevenue` is always a string with 2 decimals (`"0.00"`) | Empty DB → `"0.00"` |
| 53 | Every paginated `orderBy` adds `{ id: "asc" }` as a tie-breaker | 30 doctors with the same rating, paged at 10 → 30 unique ids, no repeats |

**As built (2026-12-20)**
- **Time zones (QA-31b, QA-32c):** `src/shared/utils/timezone.ts` does IANA arithmetic on `Intl` with no new dependency. `zonedTimeToUtc` resolves a local time that does not exist (spring-forward gap) by shifting it forward, and an ambiguous one (fall-back overlap) to the earlier instant. `zonedDayBounds` gives a day's `[start, end)`, so DST days are 23 or 25 hours long. The new `DEFAULT_TIMEZONE` (default `Asia/Kolkata`, validated at start-up) is the default for every `tz`/`timezone` parameter; an unknown zone is `400`.
- **Bulk slots:** the body takes `timezone`. `startHour` and `endHour` are wall-clock hours in it, and windows are stepped in real (UTC) time, so a window across a DST change keeps its true length and nothing is duplicated. The zone is recorded in the audit metadata.
- **Search:** `availableDate` is a calendar day in `tz`, and its window starts no earlier than now (a day already over returns an empty page without querying). Specialty and the specialty part of `query` match case-insensitively through `specialtiesNormalized`, which is GIN-indexed. **Deviation:** a `BEFORE INSERT OR UPDATE` trigger (`doctors_normalize_specialties`) maintains the column instead of the repository, so the seed, raw SQL and future writers cannot forget it; the migration backfills existing rows, and the app never writes the column.
- **Search cache (QA-34):** keys are `search:v{n}:sha256(canonical query)`, and `n` lives in `search:version`. Doctor create, verify and any profile change that changes a field, slot create, bulk and cancel, booking, a cancellation that frees a slot, and the expiry job (when it expired something) each `INCR` it after the change commits. If Redis is down, search reads and writes the database directly and logs a warning; a failed `INCR` is logged, and stale entries then age out by TTL. The TTL is `CACHE_DEFAULT_TTL_SEC`, at most 60 s when `availableDate` is given. This replaces the Phase 5 `search:doctors:dto1:` keys.
- **Availability list (QA-33):** `GET /availability` needs `doctorId` or both `startDate` and `endDate` (a date or a date-time; a date-only end includes that whole day in `tz`). Without a `doctorId` the range may be at most 31 days. `startDate` defaults to now and `status` to `AVAILABLE`. Paging: `limit` defaults to 100, maximum 500, ordered by `startTime` then `id`. The reply is `data: Slot[]` plus `meta`. A start after the end is `400`: in the schema for two bounds of the same kind, and in the service once a date is resolved in `tz`.
- **Configuration (QA-35):** `REDIS_KEY_PREFIX` is the ioredis `keyPrefix` (the MFA and auth-state stores dropped their manual prefix; verified in Redis that every search key sits under it). `DATABASE_POOL_MAX` (1–500, default 50) is set as Prisma's `connection_limit` in the datasource URL, replacing any value already in the URL. `DATABASE_POOL_MIN` is removed (Prisma has no minimum pool size). The test pool is 15, so parallel workers stay under Postgres's 100 connections.
- **Admin (QA-42, QA-52):**
  - `GET /admin/doctors?verified=&q=&page=&limit=` serves the verification queue (oldest first). `q` matches licence, email, first or last name, case-insensitively, and `verified` must be `true` or `false`.
  - `GET /admin/bookings?status=&doctorId=&patientId=&from=&to=` filters on `scheduledStartTime` and lists newest first. It shows both parties and never any notes.
  - Audit logs gain `outcome`, `from` and `to` filters; `from` after `to` is `400` everywhere.
  - Both new lists take at most 100 per page.
  - Dashboard `recentBookings` include the doctor, and `totalRevenue` is computed as a 2-dp string (`"0.00"` when nothing has been paid).
- **Stable paging (QA-53):** every paginated `orderBy` ends with `id`: search, the availability list, my-bookings, admin doctors, admin bookings, audit logs and recent bookings.
- **Found on the way (Phase 4 area):** the payment webhook inserted its idempotency row before taking the slot lock. That row's foreign key takes `KEY SHARE` on the payment, which deadlocked against a cancellation or the expiry job (slot held, then payment `FOR UPDATE`). The webhook now locks slot → consultation → payment first. Deadlocks went from about one per test run to 0 in three runs, and a regression test reproduces the window.
- **Every admin route needs MFA:** the admin-MFA test now enumerates the `/admin` routes from the route table instead of a fixed list.

---

### Phase 7: Observability, docs and tooling

| QA | Fix | Edge cases that must be tested |
| :--- | :--- | :--- |
| 48 | Metric `route` label = `routeOptions.url ?? "UNMATCHED"`; `/metrics` needs `Authorization: Bearer $METRICS_TOKEN` (or is disabled if the token isn't set in production); `/docs` is off in production unless `ENABLE_API_DOCS=true` | 1,000 random 404s → label cardinality stays at 1; `/metrics` without a token → 401 |
| 44 | Generate `docs/api/openapi.json` from the route schemas (`scripts/generate-openapi.ts`); CI fails if the committed file differs from the generated one | The contract test checks that every route has request **and** response schemas and that `components.schemas` isn't empty |
| 47 (seed) | Seed uses `upsert` everywhere with stable natural keys | `db:seed` twice → no error and the same row counts |

**As built (2026-12-20)**
- **Metric labels (QA-48a):** `route` is the matched route pattern, or `UNMATCHED` (`routeLabel()`), so the number of series is bounded by the route table. 500 unknown URLs add only `UNMATCHED`, and an id never appears in a label. The unused `amrutam_active_availability_slots` gauge (never set) is removed.
- **`/metrics` access (QA-48b):** new optional `METRICS_TOKEN` (min 32 characters, distinct from every other secret).
  - When it is set, a scrape needs `Authorization: Bearer <token>`, compared in constant time over SHA-256 digests. Anything else is `401 UNAUTHORIZED` with `WWW-Authenticate: Bearer realm="metrics"`.
  - Unset in production, `/metrics` is a `404`; unset elsewhere, it is open.
  - The route is always registered, so the route table and API document never depend on configuration.
  - `/metrics` is no longer exempt from rate limiting.
- **API docs:** new `ENABLE_API_DOCS` (`true`/`false`). The Swagger UI and `/docs/json` default to on outside production and off in production. The document itself is always built.
- **404 floods (found on the way):** `@fastify/rate-limit` skips the not-found handler by default, so unknown URLs were unlimited. They now share the per-IP limit (`429` after `RATE_LIMIT_MAX_PER_MINUTE`).
- **OpenAPI (QA-44):**
  - 19 shared DTOs (`src/app/api-components.ts`) are `components.schemas`, and every identical inline copy becomes a `$ref`, including nested ones.
  - `scripts/generate-openapi.ts` (`npm run openapi:generate`) writes `docs/api/openapi.json`; `--check` (`npm run openapi:check`, a new CI step) fails when the committed file differs. A contract test asserts the same.
  - Servers are relative (`/`), so the file does not depend on `PORT`.
  - The committed file was stale (31 of 40 paths); it is now generated.
  - `/healthz` and `/readyz` have response schemas.
  - The route table records request schemas, and a contract test requires a params schema for every path parameter and a body schema for every write. The exceptions are the webhook (verified on its raw bytes) and `logout-all` (no input).
  - `scripts/export-openapi.ts` is replaced.
- **Seed (QA-47b):** every record is keyed on a natural key: email, licence, doctor plus slot times, and booking reference. The demo consultation, payment and prescription are created once, in one transaction. Slot times are 10:00–14:30 in `DEFAULT_TIMEZONE`, no longer the server's local time. Two runs leave identical row counts (users, doctors, slots, consultations, payments, prescriptions), checked by the regression test on a throwaway database.
- **Also:** removed the deprecated, no-op `disableRequestLogging` Fastify option (Fastify has no logger here; Pino logs requests).

---

## 4b. Audit-Gap Features (Phases 8–13)

The same Definition of Done (Section 1) applies to every feature here. Each feature also has a fake for every external provider so tests run offline, plus an integration test against the real dev container where one exists (Mailpit, MinIO, LiveKit).

### Phase 8: Platform foundations

| Component | Choice | Dev/test setup | Tests |
| :--- | :--- | :--- | :--- |
| Background jobs | **BullMQ** on the existing Redis: a separate `worker` process (`src/worker.ts`, its own Docker service) for reminders, the payment-expiry reaper, emails and PDF rendering | Same Redis; jobs run inline in tests through a `JobRunner` interface | Retries with backoff, dead-letter after N attempts, duplicate job ids are deduplicated, graceful shutdown drains jobs |
| Email | `Mailer` interface → **Nodemailer SMTP** adapter; templates in `src/templates/email/*` (MJML or plain HTML) | **Mailpit** container (SMTP 1025, UI 8025); tests read the Mailpit API | Template renders with every variable; no PHI in subject lines; sending failure → job retry |
| SMS | `SmsSender` interface → console/dev adapter; production adapter (MSG91 or Twilio) added once credentials exist | Dev adapter writes to a Redis list the tests read | Phone normalised to E.164; rate limited per number |
| File storage | `ObjectStorage` interface → **S3-compatible** adapter (`@aws-sdk/client-s3`), presigned PUT/GET URLs with short expiry, private bucket | **MinIO** container | Content type is checked by **magic bytes**, not file extension; size limits per purpose; an object key can't be guessed (UUID); downloads only after a BOLA check; files that never finish uploading are cleaned up |
| PDF | **pdfkit**, rendered server-side in the worker | — | Snapshot test of the text layer; Unicode (Hindi/Devanagari) font embedded |
| Error tracking | Optional **Sentry** SDK, on only when `SENTRY_DSN` is set; PHI scrubbed by `beforeSend` | Off in tests | The scrubber removes the redaction-list keys |
| Clock | `Clock` interface (introduced in Phase 3) used by every job | Fake clock in tests | — |

**As built (2026-12-20)**
- **Jobs:** BullMQ 6 on the existing Redis, under `${REDIS_KEY_PREFIX}bull`, with a dedicated connection.
  - Job definitions with zod payloads (`src/infrastructure/jobs/definitions.ts`): `email.send`, `sms.send`, `bookings.maintenance`, `files.cleanup`. Payloads are checked when enqueued and again when run.
  - `JobQueue` interface (the plan's `JobRunner`) with `BullMqJobQueue` (production) and `InlineJobQueue` (tests: same retry and dead-letter rules, no delay). `getJobQueue()` / `setJobQueue()` give one process-wide queue.
  - `JOB_MAX_ATTEMPTS` attempts with exponential backoff (5 s, 10 s, 20 s, ...). A bad payload or a 4xx outcome (invalid template variables, a refused number, a rate limit) fails at once (`PermanentJobError` → BullMQ `UnrecoverableError`), as do unknown job names.
  - **Dead letters** are the queue's failed set: kept 7 days (at most 50,000), inspectable and retryable; completed jobs are kept 1 hour. A separate dead-letter queue was not built, because it would keep personal data (addresses in payloads) with no expiry. Each job that gives up is logged with id and name only, and reported to Sentry.
  - Job ids (`[A-Za-z0-9._-]{1,200}`) deduplicate a unit of work.
  - **Worker process** `src/worker.ts` (`npm run dev:worker`, `node dist/worker.js`, compose service `worker`, same image). It keeps `bookings.maintenance` (every `BOOKING_MAINTENANCE_INTERVAL_SEC`, removed at 0) and `files.cleanup` (every 5 min) scheduled with idempotent `upsertJobScheduler`, so the schedule exists once whatever the number of workers. On SIGTERM it finishes running jobs, then closes.
  - The API no longer runs the in-process maintenance timer (`startBookingMaintenance` removed).
- **Email:** `Mailer` → `SmtpMailer` (Nodemailer; 10 s connect and greeting, 20 s socket timeouts) and `MemoryMailer`.
  - Templates in `src/templates/email/`: `email-verification`, `password-reset`, `booking-confirmed`, `booking-cancelled`. They are plain HTML in one shared layout (no MJML), and each has a strict variable schema: a missing, unknown or invalid variable throws, so no half-filled email goes out. Links must be http(s), every variable is HTML-escaped, times are formatted in the given IANA zone, and dates accept a `Date` or an ISO timestamp (job payloads are JSON).
  - Subjects are fixed per template, so no name, date or clinical detail reaches a subject line.
  - Mailpit 1.27 runs in compose (SMTP 1026, UI 8026) and in CI.
- **SMS:** `SmsSender` → `DevSmsSender` (Redis list `sms:outbox`, last 1,000).
  - Numbers are normalised to E.164, and a 10-digit Indian mobile number gains `+91`.
  - Each number gets `SMS_RATE_LIMIT_PER_HOUR` messages; the counter key is a SHA-256 of the number, and the window is set atomically with its expiry.
  - The production provider waits for the open item in Section 8.
- **Files:** `ObjectStorage` → `S3ObjectStorage` (AWS SDK v3).
  - **Deviations:** **SeaweedFS 4.58** stands in for MinIO, whose images cannot be pulled here; it speaks the same S3 API, and the adapter is endpoint-agnostic. Uploads use a **presigned POST policy** instead of a presigned PUT, because the policy lets storage itself enforce `content-length-range 1..sizeBytes`, the exact `Content-Type` and the key.
  - API: `POST /files/uploads` (201, file plus form), `POST /files/:id/complete`, `GET /files/:id` and `GET /files/:id/download` (a signed 5-minute link, `Cache-Control: no-store`, audited).
  - Purposes: `doctor-verification` (PDF, PNG or JPEG, 10 MB, doctors) and `consultation-attachment` (PDF, PNG, JPEG or WebP, 20 MB, patients and doctors).
  - Object keys are `<purpose>/<uuid>`; the filename is display-only (no slashes or control characters, at most 200 characters) and goes out as an RFC 5987 `Content-Disposition`.
  - Completion checks the stored size and the **magic bytes** against the declared type. On a mismatch it deletes the object and marks the file `REJECTED` (422). It is idempotent once `READY`, and refused after the upload window closes.
  - Owner or admin only; everyone else gets a 404. A user may have at most 20 unfinished uploads, enforced under a per-user advisory lock, so concurrent requests cannot exceed it.
  - Audits: `FILE_UPLOAD_STARTED`, `FILE_UPLOAD_COMPLETED`, `FILE_UPLOAD_REJECTED`, `FILE_DOWNLOAD_URL_ISSUED`.
  - Storage errors become `503`. The SDK's default is no timeout at all, so the client now sets a 5 s connect and 30 s request timeout, 3 attempts. The SDK only *warns* on a request timeout unless `throwOnRequestTimeout` is set; a test against a server that never answers caught this.
  - **Cleanup:** `files.cleanup` deletes objects of uploads unfinished 1 minute past `expiresAt`, then marks them `EXPIRED`. A failed delete leaves the row `PENDING` for the next run. Completion only succeeds before `expiresAt`, so the two never act on the same file.
  - Outside production the API and the worker create the bucket at start-up if it is missing.
  - Table `file_uploads` (migration `20261223090000_file_uploads`). Consumers come in Phases 9, 11 and 12.
- **PDF:** `renderPdf(spec)` (PDFKit 0.21) with embedded, subset Noto Sans and Noto Sans Devanagari (OFL, in `assets/fonts`, copied into the image). Text is split into script runs, so mixed English and Hindi lines use the right font.
  - Tests read the text layer back with pdfjs and check both scripts, the metadata and multi-page flow.
  - **Limitation:** words with a reph or an i-matra (e.g. पर्चा, पिएं) are shaped correctly on the page, but PDFKit writes their *text layer* in glyph order, so copy-paste and search of those words come out reordered. If searchable Hindi matters for prescriptions (Phase 12), revisit with a HarfBuzz-based renderer.
- **Sentry:** `@sentry/node` **10** (11 pulls in bundler plugins with vulnerable `glob`/`minimatch`), on only with `SENTRY_DSN`.
  - Errors only: no tracing and no default integrations that attach request data.
  - Reports 5xx responses (tags: route pattern, method, correlation id; the user by id only) and jobs that gave up.
  - `scrubEvent`:
    - keeps only safe headers and the URL path;
    - drops bodies, query strings and cookies;
    - redacts extras, contexts and breadcrumbs with the QA-47 redactor;
    - cuts messages to their first line, because Prisma validation errors quote the data.
  - Tested end to end against a local fake Sentry endpoint, including that a 4xx is not reported.
- **Clock:** `Clock` / `systemClock` / `FixedClock` in `src/shared/time/clock.ts`, used by the files service; jobs that decide by time take it.
- **Found on the way (P8-01):** unscoped lists (`/admin/doctors`, `/admin/bookings`, the admin dashboard, `/admin/audit-logs`, public doctor search) load each row's account with a second Prisma query. A user deleted in between made the required relation null, and the request failed with **500** ("Inconsistent query result"; reproduced 285 times in 8 s under churn); the count could also disagree with the page. They now read in one REPEATABLE READ snapshot (`SNAPSHOT_READ`), which also makes the dashboard figures agree with each other. Regression: `phase8-platform › P8-01`.
- **Also:**
  - CI runs Mailpit (a service) and SeaweedFS (started after checkout, because it needs the repository's credentials file).
  - The coverage thresholds are raised to the Section 6 bar (lines, functions and statements 85 %, branches 80 %).
  - `docker-compose.yml` lost the obsolete `version` key and shares one environment block between `app` and `worker`.
  - **Resolved in Phase 9** (`npm audit` now reports 0): at the end of Phase 8, `npm audit --omit=dev` reported advisories that Phase 8 does not introduce:
    - `zod < 4`: memory exhaustion on oversized constrained collections. The fix is a Zod 4 migration across the codebase; Fastify's 1 MB body limit mitigates it meanwhile.
    - `@fastify/static` through `@fastify/swagger-ui` 5 (fixed in 6).
    - `glob`/`minimatch` through swagger-ui.
    - `deepmerge-ts`/`effect` through `@prisma/config` (Prisma 7).

### Phase 9: Identity and self-verification (decision D1)

- **Everyone verifies their email.** `isEmailVerified` becomes real. Registration sends a verification link (single-use token, stored hashed, 24 h expiry, resend rate-limited). Unverified accounts **can log in** but **can't book** (patients) or **submit credentials** (doctors).
- **Doctors earn the verified badge themselves.** A new `DoctorVerificationRequest` model (`status: DRAFT | SUBMITTED | APPROVED | REJECTED`, `registrationCouncil`, `registrationYear`, `licenseNumber`, uploaded documents for the license certificate, degree and government ID, `reviewedBy`, `rejectionReason`). The doctor fills it in and submits it. The admin queue (`GET /admin/verification-requests`) approves or rejects with a reason. Approval sets `Doctor.isVerified = true` (the badge). Rejection lets the doctor resubmit. Both outcomes notify the doctor by email. Changing the license number later resets the badge until it's re-reviewed.
- **Password flows:** `POST /auth/forgot-password` always returns 202 (so it can't be used to find out which emails exist); the reset token is hashed, single-use and expires in 30 minutes. A reset revokes every refresh token and bumps `tokenVersion`. `POST /auth/change-password` needs the current password. A password can't be reused within the last 5 changes (decision D9).
- **Patient profile:** `GET/PATCH /patients/me/profile` (date of birth, gender, blood group, address, emergency contact) with validated enums. The profile counts as PII: every change is audited.
- **Admin user management:** list and search users, activate or deactivate (bumps `tokenVersion`), unlock the account, reset MFA (requires the admin's own fresh MFA). Every action is audited with a reason.

Edge cases: an expired token, an already-used token, a token for a deleted user, a resubmission while one is still pending → 409, an admin can't deactivate themselves, the last remaining admin can't be deactivated.

**As built (Phase 9):**

- **Dependencies:** all `npm audit` advisories cleared. Zod 4 with `fastify-type-provider-zod` 7 (response conversions are codecs), `@fastify/swagger-ui` 6, Vitest 5, and overrides for `effect` and `deepmerge-ts` under `@prisma/config`.
- **Emailed tokens** (`user_tokens`): 256-bit, stored as SHA-256, one table with a purpose. A conditional update consumes a token, so concurrent uses can't both win; issuing a new one deletes the unused ones. Failures are audited with the reason, against the token's owner when known. The worker's hourly `auth.tokens.cleanup` removes them a day after they lapse.
- **Email verification:** resend is limited to one per minute and 5 per hour per user. The gate on booking and credential submission reads the cached auth state, which verification invalidates. If the email can't be queued, registration still succeeds and the user can ask for another link.
- **Passwords:** a reset or change revokes refresh tokens, bumps `tokenVersion`, clears the lockout and emails a notice. Change returns a fresh session. "Last 5" means the current password and the 4 before it (`password_history`). A reused password leaves the reset link usable. A completed reset also verifies the email, since the link proves the address. Reset emails are limited to 5 per address per hour.
- **Verification requests:** a partial unique index allows one open request per doctor. The licence number is copied from the profile on submit; approval requires it to be unchanged. It can't change while under review; changing it later removes the badge. The direct `PATCH /doctors/:id/verify` is gone: approval is the only way to a badge, and `POST /admin/doctors/:id/revoke-verification` removes one.
- **Admin routes authenticate on request**, before the body is validated, so callers who aren't admins get 401/403 rather than validation details.
- **Found on the way (fixed):** `mfa/disable` counted wrong codes towards the lockout but never enforced it, so a stolen session could keep guessing. It now returns `ACCOUNT_LOCKED`, as does the new admin MFA reset.
- **Tooling:** on Windows, running Vitest 5 from a lower-case drive path (`d:\...`, common in VS Code terminals) failed every file at load. The npm test scripts now go through `scripts/vitest.mjs`, which normalises the path.
- **Not testable here:** the last-active-admin rule is tested with the count stubbed, because parallel test files create admins in the same database; the count itself is tested separately.

### Phase 10: Scheduling

- **Weekly templates:** `ScheduleTemplate` (weekday, start, end, slot length, buffer, timezone, effective from/to). A daily job generates 14 days of slots ahead through the same advisory-lock path as manual creation. Changing a template never touches booked slots.
- **Rescheduling:** `POST /bookings/:id/reschedule { newSlotId }` runs in **one transaction**: lock both slots in a fixed order (sorted by id) so two reschedules can't deadlock, move the booking to the new slot and free the old one, and keep the payment. Limits: rescheduling must happen ≥ 2 h before the start, at most 2 times per booking (decision D10), and only to the same doctor.
- `GET /bookings/by-reference/:ref` (BOLA-checked); `GET /specialties` (from a catalogue table, cached); `nextAvailableSlot` on search cards through one `LATERAL` query (no N+1).

Edge cases: rescheduling to a slot taken by someone else at the same moment (concurrency test), rescheduling to the same slot, rescheduling after the consultation started → 409, timezone/DST correctness for template generation.

**As built (Phase 10):**

- **Templates** (`schedule_templates`): `GET/POST /availability/templates`, `PATCH/DELETE /availability/templates/:id`. Creating or changing one applies it at once; the worker's daily `availability.generate` job applies all of them, 14 local days ahead with today included. One declarative `sync` does both: it compares the slots a template has with the ones it should have, so repeated or concurrent runs change nothing. The slots are read in one query and inserted together, under the same per-doctor advisory lock as manual creation.
- **What a template never overrides:** a booked slot (it is marked `closeOnRelease` if it no longer fits, and closes instead of re-opening when the booking ends), a slot the doctor opened by hand, and a slot the doctor cancelled after making the template (`cancelledAt`). Slots withdrawn by a template change can come back.
- **Limits:** at most 50 templates per doctor. Templates with the same weekday and zone may not overlap (409); across zones, generation skips overlapping windows. Working hours can't cross midnight (use two templates; `24:00` is allowed as the end).
- **Job failures:** each doctor is a separate transaction. One failure doesn't stop the others, but the job fails at the end so it reaches the dead letters and Sentry. Deactivated doctors are skipped; unverified doctors get slots, hidden from the public (D5).
- **Rescheduling:** the patient only, and only a `SCHEDULED` booking; an unpaid one can be cancelled and booked again. A refusal is `409 RESCHEDULE_NOT_ALLOWED` with `errors.reason` = `NOT_SCHEDULED`, `TOO_LATE`, `LIMIT_REACHED`, `SAME_SLOT` or `DIFFERENT_DOCTOR`. The new slot is claimed by the same code as a new booking, including taking over a lapsed unpaid one. The fee paid stays, even if the doctor's fee changed. `Idempotency-Key` is supported.
- **Cancelling now re-reads the slot:** a booking can move, so a cancellation checks after locking that the booking is still on the slot it locked, and starts over if not.
- **By reference:** the same access rules and audit as by id. The reference is matched in any letter case.
- **Specialties:** a catalogue of 16 names filled by the migration, cached in Redis. A doctor's own specialties stay free text. There is no admin screen for the catalogue; changing it takes a migration.
- **Search cards:** `nextAvailableSlot` (first open slot from now, or on `availableDate`) comes from one `LATERAL` query. Search results are now cached for at most 60 seconds, and never past the start of a slot they show.
- **Found on the way (fixed), P10-01:** a doctor deactivated by an administrator stayed in search and could still be booked. Deactivated doctors are now off the public site, and booking one is `409 DOCTOR_UNAVAILABLE`. Existing bookings are left for an administrator to cancel.
- **Found on the way (fixed), P10-02:** the typecheck never covered `tests/`, because `tsconfig.json` excludes that folder. `npm run typecheck`, which CI runs, now uses `tsconfig.test.json`; the 10 type errors it found in earlier tests are fixed. None hid a failing test.
- **Not included:** emails or notifications about a reschedule. Booking notifications are Phase 13 (done there: the patient is emailed and both parties get an in-app notice).

### Phase 11: Consultation delivery

- **Video and audio:** `POST /consultations/:id/room-token` issues a **LiveKit** token. The room name is the consultation id, the identity is the user id, and the token lasts 2 h. It's only issued to the patient or assigned doctor, only while `SCHEDULED` (within 10 minutes of the start time) or `IN_PROGRESS`. A **LiveKit** dev container is added to docker-compose. A LiveKit webhook records join/leave events; the doctor joining can move the booking to `IN_PROGRESS` automatically.
- **Chat:** a `ConsultationMessage` table (body encrypted as PHI), `@fastify/websocket` at `/ws/consultations/:id` authenticated with a short-lived WS ticket, Redis pub/sub so multiple app instances can share it, plus REST history with cursor pagination. CHAT-type consultations use this as their main channel.
- **Attachments:** lab reports and images uploaded through presigned URLs (Phase 8), linked to a consultation, PHI, downloads BOLA-checked and audited.
- **Pre-visit intake:** a patient form (symptoms, duration, current medicines, allergies) submitted once before the start time and encrypted. The doctor reads it in the consultation workspace.
- **Patient history for doctors:** `GET /doctors/me/patients/:patientId/history` returns only consultations **this doctor** has had with this patient (decision D11). Each read is audited.

Edge cases: a token request by a third party → 403; a token for a cancelled consultation → 409; a WebSocket with an expired ticket → closed with code 4401; a message over the size limit; an attachment with a mismatched MIME type; intake submitted after the start → 409.

**As built (Phase 11):**

- **When it is open:** the call, the chat and sending messages follow one rule: a paid (`SCHEDULED`) booking from 10 minutes before its start until its end, or any consultation `IN_PROGRESS`. Otherwise `409 CONSULTATION_NOT_OPEN` with `errors.reason` = `NOT_CONFIRMED`, `TOO_EARLY`, `TOO_LATE`, `ENDED` or `CHAT_ONLY`. Only the patient and the assigned doctor get in; administrators do not. Refusals are audited.
- **Room tokens** (`POST /consultations/:id/room-token`): LiveKit runs with `room.auto_create: false`, so only the API opens rooms. An audio consultation's token can publish only a microphone. When a consultation ends, the worker job `video.room.close` deletes the room, so a token that is still valid can't re-enter it. LiveKit down: `503`.
- **LiveKit webhook** (`POST /webhooks/livekit`): signature checked over the raw body; joins and leaves stored once each in `consultation_call_events`.
- **Automatic start (differs from the plan):** a consultation starts when **both** parties are in the call, not when the doctor joins, because a started consultation can no longer be marked `NO_SHOW`. A chat consultation starts once both have written. The doctor can still start it by hand.
- **Chat:** `POST /consultations/:id/chat-ticket` gives a ticket that works once, for 30 seconds, and only its hash is stored. The socket is `/ws/consultations/:id?ticket=`. Messages are encrypted at rest and on Redis, numbered without gaps per consultation, and a resend with the same `clientMessageId` stores nothing new. `GET/POST /consultations/:id/messages` is the history (cursors `before`/`after`) and the fallback when a socket is down. The protocol is in `docs/operations.md`, Runbook 9.
- **Chat limits:** 4,000 characters per message, 32 KB per frame (close code 1009), 60 messages per user per minute, 300 frames per socket per minute, 5 sockets per user per instance. A heartbeat every 30 seconds drops dead sockets and those whose session was revoked or consultation closed.
- **Attachments:** `POST/GET /consultations/:id/attachments` and `GET .../attachments/:attachmentId/download`. Only the sharer's own finished upload (purpose `consultation-attachment`), at most 20, from payment until the end. A type mismatch is refused when the upload completes (`422 FILE_REJECTED`).
- **Intake:** `POST/GET /consultations/:id/intake`, once, by the patient, before the start time. Consultations carry `hasIntake`.
- **Patient history:** `GET /doctors/me/patients/:patientId/history`; a patient the doctor never had is `404`.
- **`meetingLink`** pointed at a site that does not exist; it is now the consultation's page in the web app (`APP_PUBLIC_URL/consultations/:id`).
- **Not included:** recordings, read receipts, and any screen for administrators to read chats.

### Phase 12: Clinical, payments and money

- `GET /prescriptions/my` (patient, paginated, decrypted) and `GET /prescriptions/:id/pdf` (a signed PDF with a QR code pointing to the public verification endpoint `GET /prescriptions/verify/:id/:signatureDigest`, which reveals **no PHI**, only valid/invalid plus doctor name and date).
- **Amendments:** the original stays immutable. `POST /prescriptions/:id/amendments` creates `version + 1` linked to `supersedesId`, allowed within 7 days by the issuing doctor only (decision D12). Reads return the latest version plus the history.
- **Formulary:** a `Medicine` catalogue table (Ayurvedic and allopathic, seeded) and `GET /medicines?q=` with trigram search (`pg_trgm`).
- **Razorpay adapter** behind a `PaymentProvider` interface (`createOrder`, `verifyWebhook`, `refund`). `mock` stays the default for dev and tests. Real Razorpay **test-mode** integration tests run only when `RAZORPAY_KEY_ID`/`SECRET` are set (see the open item in Section 8).
- **Refunds and disputes:** admin `POST /admin/payments/:id/refund` (full or partial, with a reason, going through the provider), `Dispute` records with status tracking.
- **Invoices and receipts:** generated as PDFs by the worker on `SUCCESS`, numbered from a gap-free per-financial-year sequence (`INV/2026-27/000123`), with GST fields configurable, stored in the object store.
- **Transaction history:** patient payment history and a doctor payout ledger (earnings per consultation minus a configurable platform fee, settled or pending).

Edge cases: a partial refund that would exceed the amount paid → 400; a duplicate refund request is idempotent; invoice numbers stay unique and gap-free under concurrency; amending after 7 days → 409; another doctor amending → 403.

**As built (Phase 12):**

- **Prescription versions:** a consultation can now have several prescriptions, one per version (`unique (consultationId, version)`, `supersedesId` unique). `POST /prescriptions/:id/amendments` takes the whole new content plus a `reason` (encrypted). Only the issuing doctor, only from the latest version (`409 PRESCRIPTION_SUPERSEDED` otherwise, also for the loser of a race), within 7 days of the **first** version (`409 AMENDMENT_WINDOW_CLOSED`). `GET /prescriptions/consultation/:id` returns the latest as `prescription` and the older ones as `history`. Audit action `PRESCRIPTION_AMENDED`.
- **Bug found (P12-01):** signatures were checked against the doctor's *current* licence number, so changing it (allowed since Phase 9) turned every earlier prescription into `signatureValid: false`. Each prescription now keeps the `doctorName` and `licenseNumber` it was issued under, and is checked against those.
- **`GET /prescriptions/my`:** the patient's prescriptions in their latest version, newest first. One that fails its integrity check has `prescription: null` (and is audited) instead of failing the list.
- **PDF (`GET /prescriptions/:id/pdf`):** made on demand by the API, never stored, `Cache-Control: no-store`; for the patient, the doctor and administrators; refused with `409 PRESCRIPTION_INTEGRITY_FAILURE` if its signature does not hold, so a forged record is never printed. A replaced version is printed with a warning. The QR code (vector, error correction M) leads to `API_PUBLIC_URL/api/v1/prescriptions/verify/:id/:digest`, where the digest is the SHA-256 of the stored signature (the signature itself is never published).
- **Public check (`GET /prescriptions/verify/:id/:signatureDigest`):** 30 requests a minute per address; an unknown id, a wrong digest and a damaged record all give the same `200 { valid: false }`; a valid one gives the doctor's name, the date, the version and `inForce`. A browser (`Accept: text/html`) gets a small page without scripts.
- **Formulary:** `GET /medicines?q=&system=&limit=` for doctors and administrators, over 77 seeded medicines (42 Ayurvedic, 35 allopathic). Ranked: the name starts with the text, contains it, a close spelling of the name, then of an ingredient. Prescriptions may still name any medicine.
- **Payment providers:** `PAYMENT_PROVIDER=mock|razorpay`. The Razorpay adapter creates orders that capture automatically, checks `x-razorpay-signature` over the raw body, reads `payment.captured/failed`, `refund.processed/failed` and `payment.dispute.*`, and refunds with `X-Refund-Idempotency` set to our refund id. `POST /payments/initiate` now returns a `checkout` (`provider`, `orderId`, `keyId`, `amountMinor`) for the provider's checkout; the order is made once and reused. A refund goes through the provider the payment was made with.
- **Refunds:** a refund is a row first, written in the transaction that decided it, then sent by the worker (`payments.refund`). `POST /admin/payments/:id/refund` needs an `Idempotency-Key`, takes an optional `amount` (default: everything left) and a reason, answers `202`; too much is `400` with `errors.available`. Cancelling a paid booking and a payment that arrives after cancellation open a refund by themselves. A refused refund is never retried by itself (Razorpay advises against it): it is logged and audited, and an administrator asks again. The payment's status follows from its refunds: partly refunded stays `SUCCESS` with `refundedAmount`.
- **Disputes:** from the provider's webhooks or recorded by an administrator (`/admin/payments/:id/disputes`, `/admin/disputes`). An undecided dispute holds its amount back from refunds; a lost one counts as money returned. One the provider reports can only get a note by hand.
- **Invoices:** the worker makes one for every successful payment (`payments.invoice`). The number comes from a counter per financial year (April to March, Indian time), incremented in the transaction that inserts the invoice, so a failure leaves no gap. Seller, GSTIN, SAC and GST rate are settings; GST is not split into CGST/SGST/IGST. `GET /payments/consultation/:id/invoice` gives the figures and a 5-minute download link (`409 INVOICE_NOT_READY` for the moment before it is made). **Not included:** credit notes for refunds.
- **Earnings and payouts:** an append-only ledger. A consultation earns its doctor once it is `COMPLETED` or `NO_SHOW` *and* paid, whichever comes last, less `PLATFORM_FEE_PERCENT`; each refund or lost dispute adds a negative entry at the same fee, also after a payout. `GET /doctors/me/earnings` (`status=PENDING|SETTLED`), `/me/earnings/summary`, `/me/payouts`. Administrators see `/admin/payouts/balances` and record each bank transfer with `POST /admin/payouts`: the amount must equal what is owed (`409 PAYOUT_MISMATCH`), the bank reference is unique.
- **Payment history:** `GET /payments/my` (patient) and `GET /admin/payments` (by patient, doctor, status, time), with refunds and invoice numbers. The dashboard revenue is what was paid less what went back.
- **The sweep:** a worker job every 5 minutes (`payments.sweep`) sends refunds and makes invoices whose own job was lost, and asks the provider about refunds still unanswered after a day.

### Phase 13: Engagement and admin insight

- **Ratings and reviews:** one review per **COMPLETED** consultation, by its patient, editable for 7 days. `Doctor.rating` and `totalReviews` are recalculated in the same transaction (with an advisory lock per doctor). Admins can moderate (hide plus reason). Public review listings show the patient's first name and last initial only.
- **Notifications:** booking confirmation, payment receipt, a reminder 24 h and 1 h before the start (BullMQ delayed jobs, cancelled or moved on cancel and reschedule), verification decision, and password changed. In-app notifications in a table plus `GET /notifications` and a mark-as-read endpoint. Per-user channel preferences.
- **Admin insight:** revenue and bookings time series (`GET /admin/analytics/timeseries?from&to&interval=day|week|month`, computed with `date_trunc`, timezone-aware), audit-log export as streamed CSV with date-range and outcome filters, plus a doctor earnings dashboard.

Edge cases: reviewing a consultation that isn't completed → 409; a second review → 409; a reminder for a consultation cancelled after the job was queued → the job is a no-op; a CSV export of 100k rows streams without loading everything into memory (memory-bound test); time-series empty buckets are zero-filled.

**As built (Phase 13):**

- **Reviews:** `POST /consultations/:id/review` (the consultation's patient, only when `COMPLETED`: `409 REVIEW_NOT_ALLOWED`; once: `409 REVIEW_EXISTS`, also for the loser of a race), `PATCH /reviews/:id` (the author, for 7 days: `409 REVIEW_EDIT_WINDOW_CLOSED`; not once hidden: `409 REVIEW_HIDDEN`; someone else's is a 404), `GET /reviews/mine`, and the public `GET /doctors/:id/reviews` (newest first; first name and last initial, no patient id; an unverified doctor's are a 404 like the profile). Ratings 1–5; comments up to 2000 characters, line breaks kept, other control characters refused.
- **The rating:** `Doctor.rating` is now the average of the visible reviews (2 places) and `NULL` until the first one; `totalReviews` counts the visible ones. Every create, edit, hide and show recounts in the same transaction, after a transaction-scoped advisory lock per doctor, so concurrent reviews can't leave a stale average (tested with 8 at once). Under that lock a second review of the same consultation is found before the insert, so the ordinary `409 REVIEW_EXISTS` never logs a database error; the unique index stays the guarantee for a writer that skips the lock (tested). A check constraint keeps `rating` null exactly when there are no reviews. Search's `rating_desc` puts unrated doctors last.
- **Audit finding fixed:** every doctor showed a 5.00 rating they never earned (the column default), and the seed claimed 128, 94 and 210 reviews that did not exist. The migration clears them; the seed now writes one real review.
- **Moderation:** `GET /admin/reviews?hidden=&doctorId=&rating=`, `POST /admin/reviews/:id/hide` (reason required) and `/unhide`. A hidden review keeps its text, leaves the rating and the public list, and its author sees that it was hidden and why. Repeating a hide or show changes nothing and is audited once.
- **Notifications:** a request that causes one only queues an event (`notifications.dispatch`, one job per event). The worker reads the record as it is then, writes an in-app notification per recipient (unique per user and `dedupeKey`), and queues the email or SMS the recipient wants, at most once (`emailQueuedAt`, `smsQueuedAt`), so retries and the sweep never send twice. Deactivated users get nothing.
  - Booking confirmed (patient: in-app and email; doctor: in-app "New booking"), on payment or an admin's override.
  - Payment receipt (patient: in-app and email).
  - Cancelled (both parties, in-app and email, the patient's mentioning a refund; for a booking never paid, only the patient).
  - Moved (patient: in-app and email; doctor: in-app).
  - Reminders 24 hours and 1 hour before the start, to both parties (in-app, email, and SMS to whoever asked for it, without names): delayed jobs. A cancellation or reschedule removes them from the queue, and one that runs anyway sees the booking changed and does nothing. A booking made less than a day ahead gets only the 1-hour one; within the hour, none.
  - Verification decisions and password changes: an in-app notice besides the existing email.
- **Preferences:** `GET`/`PATCH /notifications/preferences`: booking, payment and reminder emails (on by default), reminder SMS (off; needs a phone number, else 422) and the time zone that times in messages are written in. In-app notices and security emails can't be turned off.
- **Inbox:** `GET /notifications?unread=`, `GET /notifications/unread-count`, `POST /notifications/:id/read` (keeps the first read time; someone else's is a 404) and `POST /notifications/read-all`. Notices older than `NOTIFICATION_RETENTION_DAYS` (180) are deleted.
- **Sweep:** `notifications.sweep` every 10 minutes re-plans the reminders of bookings in the next day (a reminder that is at most 30 minutes late still goes), queues receipts and confirmations for payments of the last day that have none, and deletes old notices in batches.
- **Admin time series:** `GET /admin/analytics/timeseries?from&to&interval=day|week|month&timeZone`: bookings (made, and of those completed or cancelled), payments, gross, refunded, disputes lost and net revenue per bucket, with totals. Money counts when it moves (paid, refund settled, dispute decided). Buckets are calendar days, weeks from Monday or months of the time zone, zero-filled, correct across daylight saving; at most 366 days, 262 weeks or 120 months per request.
- **Doctor earnings dashboard:** `GET /doctors/me/earnings/timeseries`, the same buckets over the doctor's ledger: consultations, earned, reversed, net.
- **Audit export:** `GET /admin/audit-logs/export?from&to&outcome&action&resourceType&actorId` streams CSV (RFC 4180, a formula-looking cell gets a leading apostrophe), 1000 rows per query, paged by `(timestamp, id)` at full precision so rows that share a timestamp are neither repeated nor skipped; at most 366 days; 10 a minute; the export itself is audited (`ADMIN_AUDIT_LOG_EXPORTED`). Tested with 100,000 rows over a real socket: the first bytes arrive before the 25th page is read.

---

## 5. End-to-End Journeys (kept green from Phase 2 onward)

Each journey is one `tests/e2e/*.e2e.test.ts` file. It runs against a freshly migrated DB and real Redis and uses only the public HTTP API, no direct Prisma calls except for setup assertions.

1. **Patient happy path:** register → search → doctor profile → slots → book (with Idempotency-Key) → initiate payment → sandbox success → consultation SCHEDULED → doctor starts → prescription → doctor completes → patient reads the prescription (`signatureValid: true`).
2. **Cancel and rebook:** book → pay → patient cancels → refund pending → refund webhook → REFUNDED → a second patient books the same slot.
3. **Abandoned payment:** book → no payment → reaper (time-travel via an injectable clock) → slot free → rebook.
4. **Doctor onboarding:** register as DOCTOR → create profile → invisible in search → admin finds them in `/admin/doctors?verified=false` → verifies → visible in search immediately (cache invalidation).
5. **MFA lifecycle:** enable → log out → ticket can't be used as a Bearer → TOTP login → recovery-code login → the same code is rejected → refresh rotation → reuse detection revokes the family.
6. **Attacker suite:** self-register as ADMIN, use a ticket as a Bearer, read another patient's booking, prescription or payment, replay a webhook, reuse an idempotency key across users. Every attempt must fail with the right status and an audit FAILURE row.

An **injectable clock** (`src/shared/time/clock.ts`) is introduced in Phase 3 so expiry, lockout and token tests don't use `sleep`.

---

## 6. Quality Bars

- **Coverage thresholds** (raised in `vitest.config.ts` at the end of each phase): lines 85 %, branches 80 %, functions 85 %. Every touched module must have ≥ 90 % branch coverage for its state machines and validators.
- **No `as` casts on request input.** Everything comes through typed route schemas.
- **No message-text matching** for error handling. Only typed error classes and Prisma codes.
- **Every new configuration value** is validated in `environment.ts`, documented in `.env.example`, and has a safe production default (or the app fails to start).
- **Every schema change:** a forward migration, a data backfill where needed, a rollback note in the PR, and `migrate deploy` tested on a seeded DB.
- **Every behaviour change visible to the frontend** is listed in the CHANGELOG under "Breaking for clients" (see Section 7).
- **Performance guard:** the load benchmark (`npm run benchmark`) runs before and after Phases 2 and 3. p95 latency must not regress by more than 15 %. The per-request user-state lookup is the main risk, hence the Redis cache.

---

## 7. Client-Facing Breaking Changes (to announce)

| Change | Phase |
| :--- | :---: |
| Validation errors are `400 REQUEST_VALIDATION_FAILED` with `errors[]` of `{ location, path, message, code }` (previously `500`) | 1 |
| Unknown routes return an RFC 7807 `404 ROUTE_NOT_FOUND`; over-long path params return `414 URI_TOO_LONG` | 1 |
| Emails are trimmed and lower-cased; phone must be E.164 (`+` and up to 15 digits); passwords over 72 bytes are rejected | 1 |
| Stricter bounds: fee ≤ 99,999,999.99 with 2 decimals; ≤ 30 medications, each field bounded; ≤ 20 unique specialties; `durationDays` ≤ 365; empty profile update → 400 | 1 |
| An unsafe `x-correlation-id` (not `[A-Za-z0-9._:-]{1,128}`) is replaced with a generated one | 1 |
| `register` no longer accepts `role: ADMIN` | 2 |
| Refresh tokens are opaque strings; the env var `JWT_REFRESH_SECRET` is replaced by `JWT_MFA_SECRET` (must differ from `JWT_ACCESS_SECRET`) | 2 |
| `/mfa/setup` no longer returns recovery codes; `/mfa/verify` returns them plus new tokens. Re-enrolling while MFA is on needs `{ totpToken }` | 2 |
| MFA tickets are single-use; new endpoints `POST /auth/mfa/disable`, `POST /auth/logout`, `POST /auth/logout-all` | 2 |
| New error codes: `TOKEN_EXPIRED` (401), `ACCOUNT_LOCKED`, `ACCOUNT_DISABLED`, `MFA_REQUIRED` (403), `SERVICE_UNAVAILABLE` (503); every 429 is `RATE_LIMIT_EXCEEDED` | 2 |
| Admins need an MFA-verified session for everything except enrolment | 2 |
| Refresh tokens rotate: clients must store the **new** refresh token from every refresh; `POST /auth/logout` added | 2 |
| `my-bookings` is for patients and doctors only; admins use `/admin/bookings` | 3 |
| Unpaid bookings expire after `PAYMENT_HOLD_MINUTES` | 3 |
| `PATCH /consultations/:id/status` to `CANCELLED` requires `cancellationReason` | 3 |
| Booking conflicts are `409 SLOT_UNAVAILABLE` (was `409 CONFLICT`); new codes `DOCTOR_NOT_VERIFIED`, `INVALID_STATE_TRANSITION`, `IDEMPOTENCY_IN_PROGRESS`, `DOCTOR_PROFILE_REQUIRED`; database overload is `503 SERVICE_UNAVAILABLE` with `Retry-After` | 3 |
| Idempotency keys are per user and must be 1–255 visible ASCII characters; a parallel duplicate gets `409 IDEMPOTENCY_IN_PROGRESS`; a failed request releases its key | 3 |
| Bookings carry `paymentDueAt` and `activeSlotId`; a cancelled paid booking's payment is `REFUND_PENDING` (was `REFUNDED`) | 3 |
| Doctors can no longer mark an unpaid booking `SCHEDULED`; admins can with `overrideReason` | 3 |
| Bulk slot creation returns `{ created, reactivated, skipped, slots }` (was `{ createdCount }`), and `409` when every slot overlaps; re-creating a cancelled slot re-opens it | 3 |
| `GET /availability` lists only verified doctors' slots; cancelling a cancelled slot returns `200` | 3 |
| Webhook signature format `t=…,v1=…` over the raw body | 4 |
| `payments/initiate` returns `403` (not `401`) for another user's booking | 4 |
| `payments/initiate` is patient-only, moves the payment to `PENDING`, returns `amount` as a string plus `payBy` (no `checkoutUrl`), and answers `409 PAYMENT_HOLD_EXPIRED` after the hold | 4 |
| Webhook responses: `{ received: true, status }` with the outcomes listed in the Phase 4 as-built notes; unknown events are `200 EVENT_UNHANDLED`; signed but invalid bodies are `400`/`415`/`413` | 4 |
| New `GET /payments/consultation/:consultationId`; non-production `POST /payments/sandbox/:paymentId/complete`; new env var `PAYMENT_WEBHOOK_TOLERANCE_SEC`; `PAYMENT_PROVIDER` must be `mock` | 4 |
| Consultation and booking responses have `hasPrescription` and no `prescription` object; they use one DTO (no `activeSlotId`, the doctor as a public card, the patient as `{ id, firstName, lastName }`, no emails); booking creation returns the payment | 5 |
| Public doctor and search responses are `PublicDoctorDto` (no `email`, no `user.profile`; fee and rating are 2-dp strings); an unverified doctor is `404` publicly; new `GET /admin/doctors/:id` | 5 |
| Consultation notes are encrypted at rest (run `scripts/migrations/encrypt-consultation-notes.ts` on existing data); doctor notes moved to `clinicalNotes` via `PATCH /consultations/:id/notes`; the status endpoint rejects `notes` | 5 |
| Prescriptions: signature v2 with the new required `PRESCRIPTION_SIGNING_KEY`; replies carry `version`, `signatureVersion`, `signatureValid` instead of `digitalSignature`; earlier prescriptions read as `signatureValid: false`; tampered data is `409 PRESCRIPTION_INTEGRITY_FAILURE` | 5 |
| Start-up fails if any two of the JWT, MFA, data, signing and webhook secrets are equal (`MFA_ENCRYPTION_KEY` must now differ from `DATA_ENCRYPTION_KEY`) | 5 |
| Every route has a response schema: undeclared fields are dropped and timestamps are ISO strings | 5 |
| `GET /availability` needs `doctorId` or a date range, and is paginated | 6 |
| `GET /availability` replies `data: Slot[]` with `meta` (was `data.slots`); without a `doctorId` the range is at most 31 days; a date-only `endDate` includes that whole day; `tz` selects the zone | 6 |
| `totalRevenue` is always a 2-dp string (`"0.00"` when empty) | 6 |
| Bulk slot hours are local to `timezone` (default `DEFAULT_TIMEZONE`, `Asia/Kolkata`), not UTC; search `availableDate` is a day in `tz` (same default) and ignores slots already started | 6 |
| Specialty search is case-insensitive and exact on the whole specialty | 6 |
| New `GET /admin/doctors` and `GET /admin/bookings`; audit logs accept `outcome`, `from` and `to`; dashboard `recentBookings` include the doctor | 6 |
| Env: `DATABASE_POOL_MIN` removed; `DATABASE_POOL_MAX` now sets the pool (do not put `connection_limit` in `DATABASE_URL`); new `DEFAULT_TIMEZONE`; every Redis key is under `REDIS_KEY_PREFIX` | 6 |
| `/metrics` needs `Authorization: Bearer $METRICS_TOKEN` when `METRICS_TOKEN` is set (and is `404` in production without it); its `route` label is the pattern or `UNMATCHED` | 7 |
| Swagger UI and `/docs/json` are off in production unless `ENABLE_API_DOCS=true` | 7 |
| Unknown URLs (`404`) and `/metrics` count against the rate limit | 7 |
| `docs/api/openapi.json` uses named components (`$ref`) and relative servers; regenerate with `npm run openapi:generate` | 7 |
| New files API: `POST /files/uploads` → POST the file to storage with the returned form (`fields` first, the file last as `file`) → `POST /files/:id/complete`; `GET /files/:id`, `GET /files/:id/download` (signed link, 5 min). New codes `UPLOAD_INCOMPLETE` (409), `FILE_REJECTED` (422), `FILE_NOT_AVAILABLE` (409) | 8 |
| Unpaid-booking expiry and idempotency purging run in the job worker (`node dist/worker.js`), not the API: deploy at least one worker | 8 |
| New required env vars `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`; new optional `JOB_*`, `SMTP_*`, `MAIL_FROM`, `SMS_*`, `S3_*`, `FILE_*`, `SENTRY_*` (see README) | 8 |
| Admin lists, the dashboard and doctor search read in one snapshot: `meta.total` always matches the page it came with | 8 |
| Validation error details use Zod 4 issue codes and messages (e.g. `invalid_format` instead of `invalid_string`); the OpenAPI document marks timestamps `date-time` and no longer has a `PaymentView` component | 9 |
| Booking needs a verified email: `403 EMAIL_NOT_VERIFIED` until `POST /auth/verify-email`. Sessions and `/auth/me` carry `emailVerified` | 9 |
| New `/auth/verify-email`, `/auth/verify-email/resend`, `/auth/forgot-password`, `/auth/reset-password`, `/auth/change-password`. The web app needs `/verify-email?token=`, `/reset-password?token=`, `/forgot-password`, `/doctor/verification` and `/doctor/profile` pages | 9 |
| `PATCH /doctors/:id/verify` removed: use `/doctors/me/verification-requests` and `/admin/verification-requests/:id/approve` or `/reject`, and `/admin/doctors/:id/revoke-verification` | 9 |
| `licenseNumber` can be changed in `PATCH /doctors/me/profile`; doing so removes the badge | 9 |
| Profile: `gender` and `bloodGroup` are enums (`FEMALE`, `O_POSITIVE`), `dateOfBirth` is `YYYY-MM-DD`, `emergencyContact` is split into `emergencyContactName` and `emergencyContactPhone` | 9 |
| `/admin/*` answers 401/403 before validating the request; `mfa/disable` can answer `403 ACCOUNT_LOCKED` | 9 |
| New env `APP_PUBLIC_URL` (must be https when `NODE_ENV=production`, or start-up fails), `EMAIL_VERIFICATION_TTL_HOURS`, `PASSWORD_RESET_TTL_MIN` | 9 |
| Search results: each doctor carries `nextAvailableSlot` (`{ id, startTime, endTime }` or `null`) | 10 |
| Consultations carry `rescheduleCount`; a booking's `slotId` and scheduled times can now change | 10 |
| New `POST /bookings/:id/reschedule`, `GET /bookings/by-reference/:reference`, `/availability/templates` and `GET /specialties` | 10 |
| Deactivated doctors: absent from search and slot lists, `404` on their public profile, `409 DOCTOR_UNAVAILABLE` when booking | 10 |
| New `/consultations/:id/` routes: `room-token`, `chat-ticket`, `messages`, `attachments`, `intake`; the socket `/ws/consultations/:id`; `GET /doctors/me/patients/:patientId/history` | 11 |
| Consultations carry `hasIntake`; `meetingLink` is now the consultation's page in the web app, which therefore needs a `/consultations/:id` page | 11 |
| A consultation can move to `IN_PROGRESS` by itself, when both parties are in the call or have written in the chat | 11 |
| New required env `LIVEKIT_URL`, `LIVEKIT_PUBLIC_URL` (wss in production), `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`; a LiveKit server with `room.auto_create: false` and its webhook set to `/api/v1/webhooks/livekit` | 11 |
| `payments/initiate` returns `checkout` (open the provider's checkout with it); payment replies carry `refundedAmount` and `paidAt`; a partly refunded payment stays `SUCCESS`, and a refused refund on a cancelled booking leaves it `REFUND_PENDING` | 12 |
| `GET /prescriptions/consultation/:id` returns `{ prescription, history }`; prescriptions carry `doctorName`, `supersedesId` and `amendmentReason` | 12 |
| New `GET /prescriptions/my`, `/prescriptions/:id/pdf`, `/prescriptions/verify/:id/:signatureDigest`, `POST /prescriptions/:id/amendments`, `GET /medicines`, `GET /payments/my`, `GET /payments/consultation/:id/invoice`, `/doctors/me/earnings`, `/doctors/me/payouts` and the admin payment, refund, dispute and payout routes. New codes `AMENDMENT_WINDOW_CLOSED`, `PRESCRIPTION_SUPERSEDED`, `PAYMENT_NOT_REFUNDABLE`, `INVOICE_NOT_READY` (409), `PAYOUT_MISMATCH` (409) | 12 |
| `PAYMENT_PROVIDER=razorpay` with `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`; new `API_PUBLIC_URL` (https in production), `PLATFORM_FEE_PERCENT`, `INVOICE_*` | 12 |
| A doctor's `rating` is `null` until their first review (was `"5.00"` for everyone) and `totalReviews` counts visible reviews; search's `rating_desc` lists unrated doctors last, and `minRating` leaves them out | 13 |
| New `POST /consultations/:id/review`, `PATCH /reviews/:id`, `GET /reviews/mine`, `GET /doctors/:id/reviews`, `/notifications` (list, `unread-count`, `:id/read`, `read-all`, `preferences`), `GET /doctors/me/earnings/timeseries`, and for admins `/admin/reviews` (list, hide, unhide), `GET /admin/analytics/timeseries` and `GET /admin/audit-logs/export` (CSV). New codes `REVIEW_NOT_ALLOWED`, `REVIEW_EXISTS`, `REVIEW_EDIT_WINDOW_CLOSED`, `REVIEW_HIDDEN` (409) | 13 |
| Patients now get booking, receipt, reschedule, cancellation and reminder emails (and reminder SMS if they turn it on); new env `NOTIFICATION_RETENTION_DAYS` | 13 |

---

## 8. Decisions (resolved 2026-12-19)

| ID | Question | Decision |
| :--- | :--- | :--- |
| D1 | Which roles may self-register? | **PATIENT and DOCTOR.** Everyone verifies their email. Doctors start unverified and earn the verified badge by submitting credentials that an admin approves (Phase 9). Admins can't self-register. |
| D2 | Require MFA for ADMIN accounts? | **Yes.** `/admin/*` refuses tokens without `mfaVerified`. |
| D3 | Can an admin move `PENDING_PAYMENT → SCHEDULED` by hand? | **Only with a mandatory reason and an audit entry.** |
| D4 | Paid payment on cancellation | **`REFUND_PENDING` until `refund.processed`.** |
| D5 | Can unverified doctors create slots? | **Yes, but the slots are hidden from the public and can't be booked.** |
| D6 | Webhook signature format | **`t=…,v1=…` over the raw body. No compatibility flag** (nothing is deployed). |
| D7 | When can a doctor edit consultation notes? | **IN_PROGRESS, and COMPLETED for 24 h.** |
| D8 | Default timezone for date-only inputs | **`Asia/Kolkata`, overridable with `tz`.** |
| D9 | Password reuse rule | **Last 5 passwords can't be reused** (plan default). |
| D10 | Rescheduling limits | **≥ 2 h before start, at most 2 reschedules, same doctor** (plan default). |
| D11 | Patient history visible to doctors | **Only this doctor's own consultations with the patient** (plan default). |
| D12 | Prescription amendments | **Issuing doctor only, within 7 days** (plan default). |

**Open item:** real Razorpay test-mode keys, and a production SMS provider choice (MSG91 or Twilio). The Razorpay adapter is built and tested against a local server that follows Razorpay's documented behaviour; the test against Razorpay's real test mode runs when `RAZORPAY_KEY_ID` (a `rzp_test_` key) and `RAZORPAY_KEY_SECRET` are set, and is listed as skipped otherwise. SMS still uses the dev adapter.

---

## 9. Tracking

- `docs/remediation/tracker.md`: one row per QA item with the phase, status, PR, commit, and the regression test file and name.
- The audit file is updated at the end of each phase: each fixed item gets **[Fixed in PR #N]**.
- Phase PR description template: the QA items fixed, the list of tests added (unit, integration, e2e, security, concurrency), a summary of the quality-gate output, migration notes, and the breaking changes.
