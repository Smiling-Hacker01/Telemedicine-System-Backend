#!/usr/bin/env bash
# Smoke test against a running instance (plan Section 1, step 7).
# Usage: BASE_URL=http://localhost:3000 SMOKE_PHASE=3 scripts/smoke/smoke.sh
# Each check prints PASS/FAIL; the script exits non-zero if any check fails.
# Phase 3 checks create two patients and book/cancel one open slot (left open).
set -u
BASE_URL="${BASE_URL:-http://localhost:3000}"
failures=0
tmp_body=$(mktemp)
tmp_head=$(mktemp)
trap 'rm -f "$tmp_body" "$tmp_head"' EXIT

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; failures=$((failures + 1)); }

check() {
  local name="$1" expected="$2" method="$3" path="$4" body="${5:-}"
  local args=(-s -o /dev/null -w "%{http_code}" -X "$method" "$BASE_URL$path")
  if [[ -n "$body" ]]; then
    args+=(-H "content-type: application/json" --data "$body")
  fi
  local actual
  actual=$(curl "${args[@]}")
  if [[ "$actual" == "$expected" ]]; then
    pass "$name ($actual)"
  else
    fail "$name: expected $expected, got $actual"
  fi
}

# call METHOD PATH [TOKEN] [JSON_BODY] [EXTRA_HEADER] -> sets CODE and BODY
call() {
  local method="$1" path="$2" token="${3:-}" body="${4:-}" extra="${5:-}"
  local args=(-s -D "$tmp_head" -o "$tmp_body" -w "%{http_code}" -X "$method" "$BASE_URL$path")
  [[ -n "$token" ]] && args+=(-H "authorization: Bearer $token")
  [[ -n "$body" ]] && args+=(-H "content-type: application/json" --data "$body")
  [[ -n "$extra" ]] && args+=(-H "$extra")
  CODE=$(curl "${args[@]}")
  BODY=$(cat "$tmp_body")
}

# json EXPR: reads JSON on stdin, prints the value at EXPR (e.g. ".data.id").
json() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=new Function("o","return o"+process.argv[1])(JSON.parse(s));console.log(v??"")}catch{console.log("")}})' "$1"
}

expect_code() {
  local name="$1" expected="$2"
  if [[ "$CODE" == "$expected" ]]; then pass "$name ($CODE)"; else fail "$name: expected $expected, got $CODE ${BODY:0:160}"; fi
}

# Baseline checks (must pass at every phase)
check "liveness"                 200 GET  /healthz
check "readiness (db + redis)"   200 GET  /readyz
check "public search"            200 GET  "/api/v1/search/doctors?limit=5"
check "protected route needs JWT" 401 GET /api/v1/auth/me

# Phase 1 checks: validation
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

# Phase 3 checks: booking integrity
if [[ "${SMOKE_PHASE:-0}" -ge 3 ]]; then
  check "booking needs JWT" 401 POST /api/v1/bookings/ '{"slotId":"00000000-0000-4000-8000-000000000000"}'
  check "status change needs JWT" 401 PATCH /api/v1/consultations/00000000-0000-4000-8000-000000000000/status '{"status":"IN_PROGRESS"}'

  register() {
    call POST /api/v1/auth/register "" "{\"email\":\"smoke.$1.$(date +%s).$RANDOM@example.com\",\"password\":\"SmokePass1!\",\"firstName\":\"Smoke\",\"lastName\":\"Test\"}"
    echo "$BODY" | json ".data.tokens.accessToken"
  }
  now=$(node -e 'console.log(new Date().toISOString())')
  call GET "/api/v1/availability/?status=AVAILABLE&startDate=$now"
  slot=$(echo "$BODY" | json ".data.slots[0]?.id")
  if [[ -z "$slot" ]]; then
    echo "SKIP  booking cycle: no open future slot of a verified doctor (seed the database)"
  else
    alice=$(register a)
    bob=$(register b)
    key="smoke-$(date +%s)-$RANDOM"
    call POST /api/v1/bookings/ "$alice" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}" "idempotency-key: $key"
    expect_code "book an open slot" 201
    cid=$(echo "$BODY" | json ".data.consultation.id")
    call POST /api/v1/bookings/ "$alice" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}" "idempotency-key: $key"
    if [[ "$CODE" == 201 ]] && grep -qi '^x-idempotent-replay: true' "$tmp_head"; then
      pass "same key replays the booking (201, x-idempotent-replay)"
    else
      fail "same key replays the booking: got $CODE"
    fi
    call POST /api/v1/bookings/ "$bob" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}"
    expect_code "a taken slot is 409 SLOT_UNAVAILABLE" 409
    call POST "/api/v1/bookings/$cid/cancel" "$alice" '{"cancellationReason":"Smoke test cleanup"}'
    expect_code "cancel the booking" 200
    call POST /api/v1/bookings/ "$bob" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}"
    expect_code "the freed slot can be booked again" 201
    cid2=$(echo "$BODY" | json ".data.consultation.id")
    call POST "/api/v1/bookings/$cid2/cancel" "$bob" '{"cancellationReason":"Smoke test cleanup"}'
    expect_code "cancel the rebooking (slot left open)" 200
    call GET /api/v1/bookings/my-bookings "$bob"
    expect_code "my-bookings for a patient" 200
  fi
fi

# Phase 4 checks: payments and webhook
if [[ "${SMOKE_PHASE:-0}" -ge 4 ]]; then
  check "webhook without signature is 401" 401 POST /api/v1/payments/webhook '{"event":"payment.succeeded"}'
  call POST /api/v1/payments/webhook "" '{"event":"x"}' "x-amrutam-signature: t=1,v1=00"
  expect_code "webhook with a bad signature is 401" 401
  check "payment status needs JWT" 401 GET /api/v1/payments/consultation/00000000-0000-4000-8000-000000000000

  now=$(node -e 'console.log(new Date().toISOString())')
  call GET "/api/v1/availability/?status=AVAILABLE&startDate=$now"
  slot=$(echo "$BODY" | json ".data.slots[0]?.id")
  if [[ -z "$slot" ]]; then
    echo "SKIP  payment cycle: no open future slot of a verified doctor (seed the database)"
  else
    payer=$(register pay)
    call POST /api/v1/bookings/ "$payer" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}"
    expect_code "book a slot to pay for" 201
    cid=$(echo "$BODY" | json ".data.consultation.id")
    call POST /api/v1/payments/initiate "$payer" "{\"consultationId\":\"$cid\"}"
    expect_code "initiate payment" 200
    sandbox=$(echo "$BODY" | json ".data.sandboxCompleteUrl")
    if [[ -z "$sandbox" ]]; then
      echo "SKIP  sandbox payment: the server has no sandbox (production or a real provider)"
    else
      call POST "$sandbox" "$payer" '{"outcome":"success"}'
      [[ "$(echo "$BODY" | json ".status")" == "PAYMENT_SUCCESS" ]] && pass "sandbox payment succeeds" || fail "sandbox payment: $CODE ${BODY:0:160}"
      call GET "/api/v1/payments/consultation/$cid" "$payer"
      [[ "$(echo "$BODY" | json ".data.payment.consultationStatus")" == "SCHEDULED" ]] && pass "paid booking is SCHEDULED" || fail "paid booking status: ${BODY:0:160}"
    fi
    call POST "/api/v1/bookings/$cid/cancel" "$payer" '{"cancellationReason":"Smoke test cleanup"}'
    expect_code "cancel the paid booking" 200
    if [[ -n "$sandbox" ]]; then
      call GET "/api/v1/payments/consultation/$cid" "$payer"
      [[ "$(echo "$BODY" | json ".data.payment.status")" == "REFUND_PENDING" ]] && pass "cancelled paid booking is REFUND_PENDING" || fail "refund pending: ${BODY:0:160}"
      call POST "$sandbox" "$payer" '{"outcome":"refund"}'
      [[ "$(echo "$BODY" | json ".status")" == "REFUND_PROCESSED" ]] && pass "refund completes" || fail "refund: $CODE ${BODY:0:160}"
    fi
  fi
fi

echo
if [[ $failures -eq 0 ]]; then echo "Smoke: all checks passed"; else echo "Smoke: $failures check(s) failed"; fi
exit $failures
