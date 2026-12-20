#!/usr/bin/env bash
# Smoke test against a running instance (plan Section 1, step 7).
# Usage: BASE_URL=http://localhost:3000 scripts/smoke/smoke.sh
# Each check prints PASS/FAIL; the script exits non-zero if any check fails.
set -u
BASE_URL="${BASE_URL:-http://localhost:3000}"
failures=0

check() {
  local name="$1" expected="$2" method="$3" path="$4" body="${5:-}"
  local args=(-s -o /dev/null -w "%{http_code}" -X "$method" "$BASE_URL$path")
  if [[ -n "$body" ]]; then
    args+=(-H "content-type: application/json" --data "$body")
  fi
  local actual
  actual=$(curl "${args[@]}")
  if [[ "$actual" == "$expected" ]]; then
    echo "PASS  $name ($actual)"
  else
    echo "FAIL  $name: expected $expected, got $actual"
    failures=$((failures + 1))
  fi
}

# Baseline checks (must pass at every phase)
check "liveness"                 200 GET  /healthz
check "readiness (db + redis)"   200 GET  /readyz
check "public search"            200 GET  "/api/v1/search/doctors?limit=5"
check "protected route needs JWT" 401 GET /api/v1/auth/me

# Phase 1 checks (expected to FAIL until Phase 1 lands; listed so progress is visible)
if [[ "${SMOKE_PHASE:-0}" -ge 1 ]]; then
  check "validation error is 400" 400 POST /api/v1/auth/login '{"email":"x","password":""}'
  check "malformed JSON is 400"   400 POST /api/v1/auth/login '{bad'
  check "non-UUID param is 400"   400 GET  /api/v1/doctors/not-a-uuid
fi

# Phase 2 checks: auth hardening
if [[ "${SMOKE_PHASE:-0}" -ge 2 ]]; then
  check "register as ADMIN is 400"     400 POST /api/v1/auth/register '{"email":"smoke.admin@example.com","password":"SmokePass1!","firstName":"S","lastName":"A","role":"ADMIN"}'
  check "unknown refresh token is 401" 401 POST /api/v1/auth/refresh-token '{"refreshToken":"not-a-real-token"}'
  check "logout is idempotent (204)"   204 POST /api/v1/auth/logout '{"refreshToken":"not-a-real-token"}'
  check "logout-all needs JWT"         401 POST /api/v1/auth/logout-all
fi

echo
if [[ $failures -eq 0 ]]; then echo "Smoke: all checks passed"; else echo "Smoke: $failures check(s) failed"; fi
exit $failures
