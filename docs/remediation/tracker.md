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
| 31 | 1, 6 | phase1-validation › QA-31 (dates); phase6-search-admin › QA-31b (timezone) | partial: dates fixed (Phase 1); timezone open (Phase 6) | Phase 1 PR |
| 32 | 1, 5, 6 | phase1 › QA-32a; phase5 › QA-32b; phase6 › QA-32c, 32d | partial: 32a fixed (Phase 1), 32b fixed (Phase 5); 32c–d open (Phase 6) | Phase 1, Phase 5 PRs |
| 33 | 6 | phase6-search-admin › QA-33 | open | |
| 34 | 6 | phase6-search-admin › QA-34 | open | |
| 35 | 6 | phase6-search-admin › QA-35 (also covers `PAYMENT_PROVIDER`) | open | |
| 36 | 5 | phase5-phi › QA-36 | fixed | Phase 5 PR |
| 37 | 5 | phase5-phi › QA-37 | fixed | Phase 5 PR |
| 38 | 4 | phase4-payments › QA-38 | fixed | Phase 4 PR |
| 39 | 5 | phase5-phi › QA-39 | fixed | Phase 5 PR |
| 40 | 2 | phase2-auth › QA-40 | fixed | Phase 2 PR |
| 41 | 4 | phase4-payments › QA-41 | fixed | Phase 4 PR |
| 42 | 6 | phase6-search-admin › QA-42a, 42b | open | |
| 43 | 1 | phase1-validation › QA-43a, 43b | fixed | Phase 1 PR |
| 44 | 7 | phase7-observability › QA-44 | open | |
| 45 | 1 | phase1-validation › QA-45a, 45b, 45c | fixed | Phase 1 PR |
| 46 | 3 | phase3-booking › QA-46 | fixed | Phase 3 PR |
| 47 | 5, 7 | phase5-phi › QA-47a (audit); phase7 › QA-47b (seed) | partial: 47a fixed (Phase 5); 47b open (Phase 7) | Phase 5 PR |
| 48 | 7 | phase7-observability › QA-48a, 48b | open | |
| 49 | 3 | phase3-booking › QA-49 | fixed | Phase 3 PR |
| 50 | 3 | phase3-booking › QA-50 | fixed | Phase 3 PR |
| 51 | 2 | phase2-auth › QA-51a, 51b | fixed | Phase 2 PR |
| 52 | 6 | phase6-search-admin › QA-52 | open | |
| 53 | 6 | phase6-search-admin › QA-53 | open | |

**Coverage of the register:** all 53 bugs have an executable test (QA-26 as a unit test of the error classifier, added with its fix in Phase 3). 70 regression tests in total.
