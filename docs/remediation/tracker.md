# Remediation Tracker

Each bug has a regression test in `tests/regression/` that asserts the **correct** behaviour. While the bug is open the test is wrapped in `knownBug(...)` (an expected failure). The fix commit changes it to `it(...)`.
Run `SHOW_KNOWN_BUGS=1 npx vitest run tests/regression` to see every open bug fail with its real reason.

Status: `open`, `in progress`, `partial` (the regression test passes; part of the item is scheduled for a later phase, as noted), `fixed` (fixed = the test is a normal `it` and passes in CI).

| QA | Phase | Regression test | Status | PR / commit |
| :--- | :---: | :--- | :--- | :--- |
| 01 | 2 | phase2-auth › QA-01 | fixed | Phase 2 PR |
| 02 | 2 | phase2-auth › QA-02 | fixed | Phase 2 PR |
| 03 | 3 | phase3-booking › QA-03 | fixed | Phase 3 PR |
| 04 | 1 | phase1-validation › QA-04a, 04b, 04c | fixed | Phase 1 PR |
| 05 | 4 | phase4-payments › QA-05a, 05b | fixed | Phase 4 PR |
| 06 | 4 | phase4-payments › QA-06 | fixed | Phase 4 PR |
| 07 | 3 | phase3-booking › QA-07 | fixed | Phase 3 PR |
| 08 | 4 | phase4-payments › QA-08 | partial: status polling + sandbox done; real checkout is Phase 12 | Phase 4 PR |
| 09 | 2 | phase2-auth › QA-09 | fixed | Phase 2 PR |
| 10 | 2 | phase2-auth › QA-10a, 10b, 10c | fixed | Phase 2 PR |
| 11 | 2 | phase2-auth › QA-11 | fixed | Phase 2 PR |
| 12 | 2 | phase2-auth › QA-12 | fixed | Phase 2 PR |
| 13 | 2 | phase2-auth › QA-13 | fixed | Phase 2 PR |
| 14 | 5 | phase5-phi › QA-14a, 14b | fixed | Phase 5 PR |
| 15 | 3 | phase3-booking › QA-15 | fixed | Phase 3 PR |
| 16 | 3 | phase3-booking › QA-16 | fixed | Phase 3 PR |
| 17 | 3 | phase3-booking › QA-17a, 17b | fixed | Phase 3 PR |
| 18 | 3 | phase3-booking › QA-18 | fixed | Phase 3 PR |
| 19 | 3 | phase3-booking › QA-19 | fixed | Phase 3 PR |
| 20 | 3 | phase3-booking › QA-20 | fixed | Phase 3 PR |
| 21 | 4 | phase4-payments › QA-21 | fixed | Phase 4 PR |
| 22 | 4 | phase4-payments › QA-22 | fixed | Phase 4 PR |
| 23 | 5 | phase5-phi › QA-23 | fixed | Phase 5 PR |
| 24 | 3 | phase3-booking › QA-24 | fixed | Phase 3 PR |
| 25 | 3 | phase3-booking › QA-25; race: booking-integrity › "slot cancellation racing a booking" | fixed | Phase 3 PR |
| 26 | 3 | unit › booking-primitives › isRetryableTransactionError (QA-26) | fixed | Phase 3 PR |
| 27 | 1 | phase1-validation › QA-27 | fixed | Phase 1 PR |
| 28 | 1 | phase1-validation › QA-28 | fixed | Phase 1 PR |
| 29 | 1 | phase1-validation › QA-29 | fixed | Phase 1 PR |
| 30 | 1 | phase1-validation › QA-30 | fixed | Phase 1 PR |
| 31 | 1, 6 | phase1-validation › QA-31 (dates); phase6-search-admin › QA-31b (timezone) | fixed: dates (Phase 1), timezone (Phase 6) | Phase 1, Phase 6 PRs |
| 32 | 1, 5, 6 | phase1 › QA-32a; phase5 › QA-32b; phase6 › QA-32c, 32d | fixed: 32a (Phase 1), 32b (Phase 5), 32c–d (Phase 6) | Phase 1, Phase 5, Phase 6 PRs |
| 33 | 6 | phase6-search-admin › QA-33 | fixed | Phase 6 PR |
| 34 | 6 | phase6-search-admin › QA-34 | fixed | Phase 6 PR |
| 35 | 6 | phase6-search-admin › QA-35 (also covers `PAYMENT_PROVIDER`) | fixed | Phase 6 PR |
| 36 | 5 | phase5-phi › QA-36 | fixed | Phase 5 PR |
| 37 | 5 | phase5-phi › QA-37 | fixed | Phase 5 PR |
| 38 | 4 | phase4-payments › QA-38 | fixed | Phase 4 PR |
| 39 | 5 | phase5-phi › QA-39 | fixed | Phase 5 PR |
| 40 | 2 | phase2-auth › QA-40 | fixed | Phase 2 PR |
| 41 | 4 | phase4-payments › QA-41 | fixed | Phase 4 PR |
| 42 | 6 | phase6-search-admin › QA-42a, 42b | fixed | Phase 6 PR |
| 43 | 1 | phase1-validation › QA-43a, 43b | fixed | Phase 1 PR |
| 44 | 7 | phase7-observability › QA-44 | fixed | Phase 7 PR |
| 45 | 1 | phase1-validation › QA-45a, 45b, 45c | fixed | Phase 1 PR |
| 46 | 3 | phase3-booking › QA-46 | fixed | Phase 3 PR |
| 47 | 5, 7 | phase5-phi › QA-47a (audit); phase7 › QA-47b (seed) | fixed: 47a (Phase 5), 47b (Phase 7) | Phase 5, Phase 7 PRs |
| 48 | 7 | phase7-observability › QA-48a, 48b | fixed | Phase 7 PR |
| 49 | 3 | phase3-booking › QA-49 | fixed | Phase 3 PR |
| 50 | 3 | phase3-booking › QA-50 | fixed | Phase 3 PR |
| 51 | 2 | phase2-auth › QA-51a, 51b | fixed | Phase 2 PR |
| 52 | 6 | phase6-search-admin › QA-52 | fixed | Phase 6 PR |
| 53 | 6 | phase6-search-admin › QA-53 | fixed | Phase 6 PR |

**Coverage of the register:** all 53 bugs have an executable test (QA-26 as a unit test of the error classifier, added with its fix in Phase 3). 70 regression tests in total.

**Found and fixed outside the register (Phase 6):** the payment webhook inserted its idempotency row (whose foreign key takes a `KEY SHARE` lock on the payment) *before* locking the slot, inverting the slot → consultation → payment lock order. Against a cancellation or the expiry job (slot held, then payment `FOR UPDATE`) this deadlocked; Postgres logged about one deadlock per full test run, and retries usually hid it. The webhook now takes all three locks first. Regression: `payments.integration › a webhook takes the slot lock before touching the payment` (fails at ~650 ms lock wait on the old order, passes in < 300 ms). Deadlocks in three full runs after the fix: 0.

**Phase 8 (platform foundations):** no register bug; one found on the way. P8-01: unscoped lists (`/admin/doctors`, `/admin/bookings`, dashboard, audit logs, doctor search) returned 500 when an account was deleted between Prisma's page query and its `include` query; they now read in one snapshot. Regression: `phase8-platform › P8-01` (fails without the snapshot). `SHOW_KNOWN_BUGS=1 npx vitest run tests/regression` passes 71/71.

| Phase 8 component | Tests |
| :--- | :--- |
| Jobs (BullMQ worker, retries, dead letters, dedup, delays, schedules, graceful drain) | `jobs.integration` (real Redis), `phase8-core` (inline queue, handlers) |
| Email (templates, SMTP to Mailpit, SMTP failure → retry → dead letter) | `phase8-core`, `jobs.integration` |
| SMS (E.164, per-number hourly limit, outbox) | `phase8-core`, `jobs.integration` |
| Files (presigned POST, magic bytes, size, BOLA, cap, cleanup, 503s) | `files.integration`, `object-storage.integration` (real SeaweedFS), `phase8-core`, leak scanner |
| PDF (Devanagari text layer, embedded fonts, pagination) | `pdf-renderer` |
| Sentry (scrubbing, 5xx only) | `phase8-core`, `sentry.integration` (fake endpoint) |

**Phase 9 (identity and self-verification):** no register bug; one found on the way: `mfa/disable` never enforced the lockout it counted towards (test: `admin-users.integration › disabling your own MFA enforces the same lockout`). `npm audit` went from 15 advisories to 0.

| Phase 9 component | Tests |
| :--- | :--- |
| Email verification, resend limits, forgot/reset/change password, password history, token cleanup | `identity.integration`, `phase9-core` |
| Verification requests, review, revocation, licence changes | `doctor-verification.integration` (real uploads), journey J4 |
| Admin user management | `admin-users.integration` |
| Patient profile | `patient-profile.integration`, `phase9-core` |
| Leaks and contract for every new route | leak scanner, `openapi-contract` |

**Phase 10 (scheduling):** no register bug; two found on the way. P10-01: a deactivated doctor stayed searchable and bookable (test: `rescheduling.integration › P10-01`). P10-02: the typecheck skipped `tests/`; it now covers them, locally and in CI.

| Phase 10 component | Tests |
| :--- | :--- |
| Template windows, DST, overlap rules, reschedule rules, cache TTL | `phase10-core` |
| Templates, daily job, days off, booked slots, races with bookings | `schedule-templates.integration` |
| Rescheduling (limits, races for one slot, swaps, races with cancellation), by reference, specialties, search cards | `rescheduling.integration` |
| The whole flow over HTTP | journey J7 |
| Leaks and contract for every new route | leak scanner, `openapi-contract` |

**Phase 11 (consultation delivery):** no register bug. The placeholder `meetingLink` (a site that does not exist) now points at the web app.

| Phase 11 component | Tests |
| :--- | :--- |
| Opening times, who is in a call, frames, history cursors, LiveKit settings | `phase11-core` |
| Room tokens, webhook, automatic start, closing the room | `consultation-call.integration` (real LiveKit) |
| Tickets, messages across two API instances, limits, heartbeat, Redis loss, shutdown | `consultation-chat.integration` (real sockets and Redis) |
| Attachments, intake form, patient history | `consultation-records.integration` (real storage) |
| The whole visit over HTTP | journey J8 |
| Leaks and contract for every new route | leak scanner, `openapi-contract` |

**Phase 12 (clinical, payments and money):** no register bug; two found on the way. P12-01: a doctor changing their licence number made all their earlier prescriptions read as `signatureValid: false` (test: `prescription-versions.integration › a doctor's new licence number does not spoil what they signed before`). P12-02, found by the new state-machine test before it shipped: allowing `REFUND_PENDING → SUCCESS` (a refused refund) also let a repeated `payment.succeeded` event undo a pending refund (test: `refunds-and-disputes.integration › part, then the rest`).

| Phase 12 component | Tests |
| :--- | :--- |
| Money arithmetic, statuses, GST, invoice numbers, Razorpay and mock formats, printed prescription and its QR code (read back by a QR decoder), settings | `phase12-core`, `payments-core` |
| Refunds (admin, cancellation, late payment, idempotency, races, provider answers), disputes, the sweep | `refunds-and-disputes.integration` |
| Invoices (gap-free under concurrency and failures, storage, access), earnings, payouts, payment lists, revenue | `invoices-and-payouts.integration` (real storage) |
| Amendments, the patient's list, PDF, public check and its rate limit, medicine search | `prescription-versions.integration` |
| Razorpay adapter against a local server, and through the API | `razorpay.integration` (real test mode only with keys) |
| The whole flow over HTTP | journey J9 |
| Leaks and contract for every new route | leak scanner, `openapi-contract` |

**Phase 13 (engagement and admin insight):** no register bug. Audit finding fixed: every doctor showed a 5.00 rating nobody gave (the column default) and the seed claimed reviews that did not exist (test: `reviews.integration › a new doctor has no rating until the first review`). Also found: the booking emails written in Phase 8 were never sent by anything; they now are.

| Phase 13 component | Tests |
| :--- | :--- |
| CSV escaping, time buckets and limits, review rules, notification events and job ids, reminder planning, preferences, the new emails | `phase13-core` |
| Reviews, the rating under concurrency, editing window, moderation, public listing, search order | `reviews.integration` |
| What each event sends and to whom, once; preferences; reminders dropped for cancelled or moved bookings; inbox; the sweep; the job queue | `notifications.integration` |
| Time series (zones, daylight saving, empty buckets, limits), doctor earnings, the CSV export (filters, escaping, 100,000 rows streamed) | `admin-insight.integration` |
| The whole flow over HTTP | journey J10 |
| Leaks and contract for every new route | leak scanner, `openapi-contract` |

**Register closed (Phase 7):** all 53 audited bugs are fixed. No `knownBug` remains, and `SHOW_KNOWN_BUGS=1 npx vitest run tests/regression` passes 70/70. QA-08 stays marked partial only because the real payment gateway checkout is the Phase 12 feature; its bug (no way to learn a payment's status) is fixed. Phases 8–13 are the audit-gap features.
