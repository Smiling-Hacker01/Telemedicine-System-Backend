#!/usr/bin/env bash
# Smoke test against a running instance (plan Section 1, step 7).
# Usage: BASE_URL=http://localhost:3000 SMOKE_PHASE=3 scripts/smoke/smoke.sh
# Each check prints PASS/FAIL; the script exits non-zero if any check fails.
# Phase 3 checks create two patients and book/cancel one open slot (left open).
# Booking needs a verified email (Phase 9), so from phase 3 on the worker must
# be running and MAILPIT_URL must be the Mailpit it delivers to.
set -u
BASE_URL="${BASE_URL:-http://localhost:3000}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8026}"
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

# mailed_token EMAIL PAGE: waits for the newest email to EMAIL that links to
# PAGE (verify-email, reset-password) and prints the token in the link.
mailed_token() {
  node -e '
    const [base, to, page] = process.argv.slice(1);
    const re = new RegExp("/" + page + "\\?token=([A-Za-z0-9_-]{43})");
    (async () => {
      for (let i = 0; i < 100; i++) {
        const q = encodeURIComponent("to:\"" + to + "\"");
        const found = await (await fetch(base + "/api/v1/search?query=" + q)).json();
        for (const m of found.messages) {
          const msg = await (await fetch(base + "/api/v1/message/" + m.ID)).json();
          const hit = re.exec(msg.Text);
          if (hit) return console.log(hit[1]);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    })().catch(() => {});' "$MAILPIT_URL" "$1" "$2"
}

# verify_email EMAIL: follows the link in the verification email.
verify_email() {
  call POST /api/v1/auth/verify-email "" "{\"token\":\"$(mailed_token "$1" verify-email)\"}"
  [[ "$CODE" == 200 ]] || echo "verify $1: $CODE ${BODY:0:160}" >&2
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
    local address="smoke.$1.$(date +%s).$RANDOM@example.com" token
    call POST /api/v1/auth/register "" "{\"email\":\"$address\",\"password\":\"SmokePass1!\",\"firstName\":\"Smoke\",\"lastName\":\"Test\"}"
    if [[ "$CODE" == 429 ]]; then # sign-ups are limited per minute: wait, then try once more
      sleep "$(grep -i '^retry-after:' "$tmp_head" | tr -dc '0-9')"
      call POST /api/v1/auth/register "" "{\"email\":\"$address\",\"password\":\"SmokePass1!\",\"firstName\":\"Smoke\",\"lastName\":\"Test\"}"
    fi
    token=$(echo "$BODY" | json ".data.tokens.accessToken")
    verify_email "$address"
    echo "$token"
  }
  now=$(node -e 'console.log(new Date().toISOString())')
  later=$(node -e 'console.log(new Date(Date.now() + 30 * 864e5).toISOString())')
  call GET "/api/v1/availability/?status=AVAILABLE&startDate=$now&endDate=$later"
  slot=$(echo "$BODY" | json ".data[0]?.id")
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
  later=$(node -e 'console.log(new Date(Date.now() + 30 * 864e5).toISOString())')
  call GET "/api/v1/availability/?status=AVAILABLE&startDate=$now&endDate=$later"
  slot=$(echo "$BODY" | json ".data[0]?.id")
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

# Phase 5 checks: PHI / PII exposure
if [[ "${SMOKE_PHASE:-0}" -ge 5 ]]; then
  cipher='[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+'
  call GET "/api/v1/search/doctors?limit=20"
  if [[ "$CODE" == 200 ]] && ! grep -q '"email"' "$tmp_body"; then pass "search has no email fields"; else fail "search leaks email: $CODE"; fi
  doc=$(echo "$BODY" | json ".data[0]?.id")
  if [[ -n "$doc" ]]; then
    call GET "/api/v1/doctors/$doc"
    if [[ "$CODE" == 200 ]] && ! grep -qE '"(email|phone|address|dateOfBirth)"' "$tmp_body"; then pass "public doctor profile is the public DTO"; else fail "public doctor profile: $CODE ${BODY:0:160}"; fi
  fi

  # The seeded demo consultation (if this database was seeded by Phase 5+).
  call POST /api/v1/auth/login "" '{"email":"rahul.verma@example.com","password":"AmrutamSecure2026!"}'
  seeded=$(echo "$BODY" | json ".data.tokens?.accessToken")
  if [[ -z "$seeded" ]]; then
    echo "SKIP  seeded prescription: the seed patient cannot log in (not seeded)"
  else
    call GET "/api/v1/bookings/my-bookings?status=COMPLETED" "$seeded"
    demo=$(echo "$BODY" | json ".data.find(c=>c.hasPrescription)?.id")
    if [[ -z "$demo" ]]; then
      echo "SKIP  seeded prescription: no completed consultation with a prescription"
    else
      call GET "/api/v1/prescriptions/consultation/$demo" "$seeded"
      [[ "$(echo "$BODY" | json ".data.prescription.signatureValid")" == "true" ]] && pass "seeded prescription verifies (signature v2)" || fail "seeded prescription signature: ${BODY:0:200}"
      call GET "/api/v1/consultations/$demo" "$seeded"
      if [[ "$CODE" == 200 ]] && ! grep -qE "$cipher" "$tmp_body" && [[ -n "$(echo "$BODY" | json ".data.consultation.clinicalNotes")" ]]; then
        pass "consultation shows decrypted notes and no ciphertext"
      else
        fail "consultation view: $CODE ${BODY:0:200}"
      fi
    fi
  fi

  now=$(node -e 'console.log(new Date().toISOString())')
  later=$(node -e 'console.log(new Date(Date.now() + 30 * 864e5).toISOString())')
  call GET "/api/v1/availability/?status=AVAILABLE&startDate=$now&endDate=$later"
  slot=$(echo "$BODY" | json ".data[0]?.id")
  if [[ -z "$slot" ]]; then
    echo "SKIP  notes cycle: no open future slot of a verified doctor (seed the database)"
  else
    noter=$(register notes)
    call POST /api/v1/bookings/ "$noter" "{\"slotId\":\"$slot\",\"notes\":\"Smoke reason for visit\"}"
    expect_code "book with notes" 201
    cid=$(echo "$BODY" | json ".data.consultation.id")
    [[ "$(echo "$BODY" | json ".data.consultation.notes")" == "Smoke reason for visit" ]] && pass "booking notes come back as plaintext" || fail "booking notes: ${BODY:0:160}"
    if grep -qE "$cipher|\"prescription\"|\"email\"" "$tmp_body"; then fail "booking reply leaks ciphertext, prescription or email"; else pass "booking reply has no ciphertext, prescription or email"; fi
    call PATCH "/api/v1/consultations/$cid/notes" "$noter" '{"clinicalNotes":"Patients cannot write these"}'
    expect_code "a patient cannot write clinical notes" 403
    call POST "/api/v1/bookings/$cid/cancel" "$noter" '{"cancellationReason":"Smoke test cleanup"}'
    expect_code "cancel the notes booking" 200
  fi
fi

# Phase 6 checks: search, availability & admin
if [[ "${SMOKE_PHASE:-0}" -ge 6 ]]; then
  check "availability list needs a doctorId or a date range" 400 GET "/api/v1/availability/"
  check "unscoped availability range is capped at 31 days" 400 GET "/api/v1/availability/?startDate=2030-01-01&endDate=2030-03-01"
  check "availability start after end is 400" 400 GET "/api/v1/availability/?startDate=2030-01-02&endDate=2030-01-01"
  check "search rejects an unknown tz" 400 GET "/api/v1/search/doctors?availableDate=2030-01-15&tz=Mars/Base"
  call GET "/api/v1/availability/?startDate=2030-01-01&endDate=2030-01-31&limit=5"
  if [[ "$CODE" == 200 && -n "$(echo "$BODY" | json ".meta.totalPages")" ]]; then pass "availability list is paginated"; else fail "availability pagination: $CODE ${BODY:0:160}"; fi
  call GET "/api/v1/search/doctors?specialty=ayurveda&limit=50"
  lower=$(echo "$BODY" | json ".meta.total")
  call GET "/api/v1/search/doctors?specialty=AYURVEDA&limit=50"
  upper=$(echo "$BODY" | json ".meta.total")
  if [[ -n "$lower" && "$lower" -gt 0 && "$lower" == "$upper" ]]; then pass "specialty search is case-insensitive ($lower = $upper)"; else fail "specialty case: $lower vs $upper"; fi
  check "admin doctor list needs JWT" 401 GET /api/v1/admin/doctors
  check "admin booking list needs JWT" 401 GET /api/v1/admin/bookings
  pat=$(register admincheck)
  call GET /api/v1/admin/doctors "$pat"
  expect_code "a patient cannot list doctors as admin" 403
  call GET /api/v1/admin/bookings "$pat"
  expect_code "a patient cannot list bookings as admin" 403
fi

# Phase 7 checks: observability and docs (pass METRICS_TOKEN to scrape)
if [[ "${SMOKE_PHASE:-0}" -ge 7 ]]; then
  check "metrics without a token is 401" 401 GET /metrics
  call GET /metrics "not-the-metrics-token"
  expect_code "metrics with a wrong token is 401" 401
  if [[ -n "${METRICS_TOKEN:-}" ]]; then
    junk="/api/v1/smoke-junk-$RANDOM$RANDOM"
    call GET "$junk"
    call GET /metrics "$METRICS_TOKEN"
    expect_code "metrics with the token is 200" 200
    if grep -q "smoke-junk" "$tmp_body"; then fail "an unknown URL became a metric label"; else pass "unknown URLs are labelled UNMATCHED"; fi
    if grep -q 'route="/api/v1/search/doctors"' "$tmp_body"; then pass "matched routes are labelled by pattern"; else fail "no pattern label for search"; fi
  else
    echo "SKIP  metrics scrape: METRICS_TOKEN not given to the smoke script"
  fi
  call GET /docs/json
  if [[ "$CODE" == 200 && "$(echo "$BODY" | json ".components.schemas.PublicDoctor ? 'yes' : ''")" == yes ]]; then pass "API document has named components"; else echo "INFO  /docs/json is $CODE (off in production unless ENABLE_API_DOCS=true)"; fi
fi

# Phase 8 checks: file uploads through object storage (needs S3 reachable at
# the presigned URL; the job worker is checked separately, see operations.md)
if [[ "${SMOKE_PHASE:-0}" -ge 8 ]]; then
  check "file upload needs JWT" 401 POST /api/v1/files/uploads '{"purpose":"consultation-attachment","filename":"a.pdf","contentType":"application/pdf","sizeBytes":10}'
  check "file metadata needs JWT" 401 GET /api/v1/files/00000000-0000-4000-8000-000000000000
  register8() {
    call POST /api/v1/auth/register "" "{\"email\":\"smoke.files.$1.$(date +%s).$RANDOM@example.com\",\"password\":\"SmokePass1!\",\"firstName\":\"Smoke\",\"lastName\":\"Files\"}"
    echo "$BODY" | json ".data.tokens.accessToken"
  }
  # send_form FILE TYPE: posts the presigned form from $BODY to object storage
  send_form() {
    local file="$1" type="$2" url
    url=$(echo "$BODY" | json ".data.upload.url")
    local args=(-s -o /dev/null -w "%{http_code}" -X POST "$url")
    while IFS= read -r line; do
      args+=(--form-string "$line")
    done < <(echo "$BODY" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const [k,v] of Object.entries(JSON.parse(s).data.upload.fields))console.log(k+"="+v)})')
    # Git Bash on Windows does not translate a path inside "file=@...".
    command -v cygpath >/dev/null 2>&1 && file=$(cygpath -m "$file")
    args+=(-F "file=@$file;type=$type")
    curl "${args[@]}"
  }
  owner=$(register8 owner)
  other=$(register8 other)
  pdf=$(mktemp)
  printf '%%PDF-1.4\n%% smoke test file\n%%%%EOF\n' > "$pdf"
  size=$(wc -c < "$pdf" | tr -d ' ')
  call POST /api/v1/files/uploads "$owner" "{\"purpose\":\"consultation-attachment\",\"filename\":\"smoke-report.pdf\",\"contentType\":\"application/pdf\",\"sizeBytes\":$size}"
  expect_code "start an upload" 201
  fid=$(echo "$BODY" | json ".data.file.id")
  stored=$(send_form "$pdf" application/pdf)
  [[ "$stored" == 204 ]] && pass "object storage accepts the presigned upload (204)" || fail "presigned upload: $stored"
  call POST "/api/v1/files/$fid/complete" "$owner"
  expect_code "complete the upload" 200
  [[ "$(echo "$BODY" | json ".data.file.status")" == READY ]] && pass "file is READY" || fail "file status: ${BODY:0:160}"
  call GET "/api/v1/files/$fid" "$other"
  expect_code "another user cannot see the file" 404
  call GET "/api/v1/files/$fid/download" "$other"
  expect_code "another user cannot download the file" 404
  call GET "/api/v1/files/$fid/download" "$owner"
  expect_code "owner gets a download link" 200
  link=$(echo "$BODY" | json ".data.download.url")
  got=$(mktemp)
  dl=$(curl -s -o "$got" -w "%{http_code}" "$link")
  if [[ "$dl" == 200 ]] && cmp -s "$pdf" "$got"; then pass "download link returns the same bytes"; else fail "download: $dl"; fi
  # Declared PNG, but the bytes are text: rejected and deleted.
  txt=$(mktemp)
  echo "<html>not an image</html>" > "$txt"
  tsize=$(wc -c < "$txt" | tr -d ' ')
  call POST /api/v1/files/uploads "$owner" "{\"purpose\":\"consultation-attachment\",\"filename\":\"fake.png\",\"contentType\":\"image/png\",\"sizeBytes\":$tsize}"
  fake=$(echo "$BODY" | json ".data.file.id")
  stored=$(send_form "$txt" image/png)
  call POST "/api/v1/files/$fake/complete" "$owner"
  expect_code "content that is not the declared type is rejected" 422
  call POST /api/v1/files/uploads "$owner" '{"purpose":"doctor-verification","filename":"x.pdf","contentType":"application/pdf","sizeBytes":10}'
  expect_code "a patient cannot upload verification documents" 403
  rm -f "$pdf" "$got" "$txt"
fi

# Phase 9 checks: identity, self-verification, profile, user management
if [[ "${SMOKE_PHASE:-0}" -ge 9 ]]; then
  check "admin user list needs JWT" 401 GET /api/v1/admin/users
  check "admin actions authenticate before validating" 401 POST /api/v1/admin/users/x/deactivate '{}'
  check "a made-up link token is 400" 400 POST /api/v1/auth/verify-email "{\"token\":\"$(printf 'A%.0s' {1..43})\"}"
  check "forgot password for an unknown address is 202" 202 POST /api/v1/auth/forgot-password '{"email":"nobody.smoke@example.com"}'

  # A doctor signs up; nothing is possible before the email is verified.
  docmail="smoke.doctor.$(date +%s).$RANDOM@example.com"
  call POST /api/v1/auth/register "" "{\"email\":\"$docmail\",\"password\":\"SmokePass1!\",\"firstName\":\"Smoke\",\"lastName\":\"Doctor\",\"role\":\"DOCTOR\"}"
  doctok=$(echo "$BODY" | json ".data.tokens.accessToken")
  docuser=$(echo "$BODY" | json ".data.user.id")
  call POST /api/v1/doctors/profile "$doctok" "{\"licenseNumber\":\"SMOKE-$RANDOM-$RANDOM\",\"specialties\":[\"Smoke\"],\"experienceYears\":3,\"consultationFee\":300}"
  docid=$(echo "$BODY" | json ".data.doctor.id")
  pdf=$(mktemp)
  printf '%%PDF-1.4\n%% smoke document\n%%%%EOF\n' > "$pdf"
  size=$(wc -c < "$pdf" | tr -d ' ')
  files=()
  for name in licence degree id; do
    call POST /api/v1/files/uploads "$doctok" "{\"purpose\":\"doctor-verification\",\"filename\":\"$name.pdf\",\"contentType\":\"application/pdf\",\"sizeBytes\":$size}"
    fid=$(echo "$BODY" | json ".data.file.id")
    send_form "$pdf" application/pdf >/dev/null
    call POST "/api/v1/files/$fid/complete" "$doctok"
    files+=("$fid")
  done
  rm -f "$pdf"
  call POST /api/v1/doctors/me/verification-requests "$doctok" "{\"registrationCouncil\":\"Smoke Council\",\"registrationYear\":2015,\"licenseFileId\":\"${files[0]}\",\"degreeFileId\":\"${files[1]}\",\"governmentIdFileId\":\"${files[2]}\"}"
  expect_code "doctor drafts a verification request" 201
  req=$(echo "$BODY" | json ".data.request.id")
  call POST "/api/v1/doctors/me/verification-requests/$req/submit" "$doctok"
  expect_code "submitting needs a verified email" 403
  verify_email "$docmail"
  expect_code "the emailed link verifies the address" 200
  call POST "/api/v1/doctors/me/verification-requests/$req/submit" "$doctok"
  expect_code "submit for review" 200
  call POST /api/v1/doctors/me/verification-requests "$doctok" '{}'
  expect_code "a second request while one is pending is 409" 409

  # The seeded admin enrols in MFA, then reviews.
  call POST /api/v1/auth/login "" '{"email":"admin@amrutam.co.in","password":"AmrutamSecure2026!"}'
  admtok=$(echo "$BODY" | json ".data.tokens?.accessToken")
  if [[ -z "$admtok" ]]; then
    echo "SKIP  admin review: the seed admin is missing or already uses MFA"
  else
    call GET /api/v1/admin/users "$admtok"
    expect_code "an admin without MFA is refused" 403
    call POST /api/v1/auth/mfa/setup "$admtok" '{}'
    code=$(echo "$BODY" | json ".data.secret" | node -e 'const O=require("otpauth");let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(new O.TOTP({secret:O.Secret.fromBase32(s.trim())}).generate()))')
    call POST /api/v1/auth/mfa/verify "$admtok" "{\"token\":\"$code\"}"
    admtok=$(echo "$BODY" | json ".data.tokens.accessToken")
    call GET "/api/v1/admin/verification-requests?doctorId=$docid" "$admtok"
    [[ "$(echo "$BODY" | json ".data[0]?.id")" == "$req" ]] && pass "the request is in the admin queue" || fail "admin queue: $CODE ${BODY:0:160}"
    call GET "/api/v1/files/${files[0]}/download" "$admtok"
    expect_code "the reviewer can open a document" 200
    check "an unverified doctor is not public" 404 GET "/api/v1/doctors/$docid"
    call POST "/api/v1/admin/verification-requests/$req/approve" "$admtok" '{}'
    expect_code "approve" 200
    check "an approved doctor is public" 200 GET "/api/v1/doctors/$docid"
    call POST "/api/v1/admin/users/$docuser/deactivate" "$admtok" '{"reason":"Smoke test of deactivation"}'
    expect_code "deactivate the account" 200
    call GET /api/v1/auth/me "$doctok"
    expect_code "a deactivated user's token stops working" 401
  fi

  # Patient profile and password reset.
  patmail="smoke.reset.$(date +%s).$RANDOM@example.com"
  call POST /api/v1/auth/register "" "{\"email\":\"$patmail\",\"password\":\"SmokePass1!\",\"firstName\":\"Smoke\",\"lastName\":\"Reset\"}"
  pattok=$(echo "$BODY" | json ".data.tokens.accessToken")
  call PATCH /api/v1/patients/me/profile "$pattok" '{"dateOfBirth":"1990-02-28","bloodGroup":"O_POSITIVE"}'
  [[ "$(echo "$BODY" | json ".data.profile.dateOfBirth")" == "1990-02-28" ]] && pass "patient profile saves a calendar date" || fail "patient profile: $CODE ${BODY:0:160}"
  call POST /api/v1/auth/forgot-password "" "{\"email\":\"$patmail\"}"
  expect_code "forgot password is 202" 202
  reset=$(mailed_token "$patmail" reset-password)
  call POST /api/v1/auth/reset-password "" "{\"token\":\"$reset\",\"newPassword\":\"SmokePass1!\"}"
  expect_code "a recent password is refused" 400
  call POST /api/v1/auth/reset-password "" "{\"token\":\"$reset\",\"newPassword\":\"SmokePass2!new\"}"
  expect_code "reset with the emailed link" 200
  call GET /api/v1/auth/me "$pattok"
  expect_code "a reset ends existing sessions" 401
  call POST /api/v1/auth/login "" "{\"email\":\"$patmail\",\"password\":\"SmokePass2!new\"}"
  expect_code "sign in with the new password" 200
fi

# Phase 10 checks: scheduling (uses the seeded doctor; cleans up after itself)
if [[ "${SMOKE_PHASE:-0}" -ge 10 ]]; then
  call GET /api/v1/specialties
  [[ "$(echo "$BODY" | json ".data.specialties.some(s=>s.slug==='ayurveda')")" == "true" ]] && pass "the specialties catalogue is public" || fail "specialties: $CODE ${BODY:0:160}"
  check "templates need JWT" 401 GET /api/v1/availability/templates
  check "booking by reference needs JWT" 401 GET /api/v1/bookings/by-reference/AMR-20260101-ABCDEFGH
  call GET "/api/v1/search/doctors?limit=1"
  [[ "$(echo "$BODY" | json ".data[0].nextAvailableSlot===undefined")" == "false" ]] && pass "search cards carry nextAvailableSlot" || fail "search card: ${BODY:0:200}"

  call POST /api/v1/auth/login "" '{"email":"dr.sharma@amrutam.co.in","password":"AmrutamSecure2026!"}'
  drtok=$(echo "$BODY" | json ".data.tokens?.accessToken")
  if [[ -z "$drtok" ]]; then
    echo "SKIP  schedule template: the seeded doctor cannot log in"
  else
    # Three days ahead, late evening: clear of the seeded slots.
    wd=$(node -e 'console.log(["SUNDAY","MONDAY","TUESDAY","WEDNESDAY","THURSDAY","FRIDAY","SATURDAY"][new Date(Date.now()+3*864e5+198e5).getUTCDay()])')
    call POST /api/v1/availability/templates "$drtok" "{\"weekday\":\"$wd\",\"startTime\":\"21:00\",\"endTime\":\"23:00\",\"slotDurationMinutes\":30,\"bufferMinutes\":0,\"timezone\":\"Asia/Kolkata\"}"
    expect_code "create a weekly template" 201
    tid=$(echo "$BODY" | json ".data.template.id")
    [[ "$(echo "$BODY" | json ".data.slots.created+o.data.slots.reactivated")" == "8" ]] && pass "two weeks of slots open at once" || fail "template slots: ${BODY:0:300}"
    call POST /api/v1/availability/templates "$drtok" "{\"weekday\":\"$wd\",\"startTime\":\"22:00\",\"endTime\":\"23:30\",\"timezone\":\"Asia/Kolkata\"}"
    expect_code "an overlapping template is 409" 409
    call GET /api/v1/doctors/me/profile "$drtok"
    drid=$(echo "$BODY" | json ".data.doctor.id")
    from=$(node -e 'console.log(new Date(Date.now()+3*864e5+198e5).toISOString().slice(0,10)+"T21:00:00%2B05:30")')
    call GET "/api/v1/availability/?doctorId=$drid&startDate=$from&limit=3"
    s1=$(echo "$BODY" | json ".data[0].id"); s2=$(echo "$BODY" | json ".data[1].id"); s3=$(echo "$BODY" | json ".data[2].id")
    mover=$(register move)
    call POST /api/v1/bookings/ "$mover" "{\"slotId\":\"$s1\"}"
    expect_code "book a generated slot" 201
    cid=$(echo "$BODY" | json ".data.consultation.id"); ref=$(echo "$BODY" | json ".data.consultation.bookingReference")
    call POST "/api/v1/bookings/$cid/reschedule" "$mover" "{\"newSlotId\":\"$s2\"}"
    [[ "$CODE" == 409 && "$(echo "$BODY" | json ".errors.reason")" == "NOT_SCHEDULED" ]] && pass "an unpaid booking can't be rescheduled (409)" || fail "unpaid reschedule: $CODE ${BODY:0:160}"
    call POST /api/v1/payments/initiate "$mover" "{\"consultationId\":\"$cid\"}"
    sandbox=$(echo "$BODY" | json ".data.sandboxCompleteUrl")
    if [[ -z "$sandbox" ]]; then
      echo "SKIP  reschedule: the server has no sandbox to pay with"
    else
      call POST "$sandbox" "$mover" '{"outcome":"success"}'
      call POST "/api/v1/bookings/$cid/reschedule" "$mover" "{\"newSlotId\":\"$s2\"}"
      expect_code "reschedule" 200
      [[ "$(echo "$BODY" | json ".data.consultation.payment.status")" == "SUCCESS" ]] && pass "the payment stays with the booking" || fail "payment after move: ${BODY:0:200}"
      call POST "/api/v1/bookings/$cid/reschedule" "$mover" "{\"newSlotId\":\"$s3\"}"
      expect_code "reschedule again" 200
      call POST "/api/v1/bookings/$cid/reschedule" "$mover" "{\"newSlotId\":\"$s1\"}"
      expect_code "a third move is 409" 409
    fi
    call GET "/api/v1/bookings/by-reference/$ref" "$mover"
    [[ "$(echo "$BODY" | json ".data.consultation.id")" == "$cid" ]] && pass "find the booking by its reference" || fail "by reference: $CODE ${BODY:0:160}"
    call GET "/api/v1/bookings/by-reference/$ref" "$(register nosy)"
    expect_code "a stranger with the reference is 403" 403
    call DELETE "/api/v1/availability/templates/$tid" "$drtok"
    expect_code "delete the template" 200
    call GET "/api/v1/bookings/$cid" "$mover"
    [[ "$(echo "$BODY" | json ".data.consultation.slot.status")" == "BOOKED" ]] && pass "the booked slot survives the template" || fail "booked slot: ${BODY:0:200}"
    call POST "/api/v1/bookings/$cid/cancel" "$mover" '{"cancellationReason":"Smoke test cleanup"}'
    [[ "$(echo "$BODY" | json ".data.consultation.slot.status")" == "CANCELLED" ]] && pass "and closes when the booking is cancelled" || fail "freed slot: $CODE ${BODY:0:200}"
  fi
fi

# chat_exchange WS_PATH_A WS_PATH_B: A greets, B must hear it; prints "ok" or
# what went wrong. Needs Node 22 (built-in WebSocket).
chat_exchange() {
  node -e '
    const [base, a, b] = process.argv.slice(1);
    const url = (p) => base.replace(/^http/, "ws") + p;
    const text = "smoke " + Date.now();
    const A = new WebSocket(url(a)), B = new WebSocket(url(b));
    const end = (m) => { console.log(m); process.exit(0); };
    setTimeout(() => end("timed out"), 10000);
    let ready = 0;
    const onReady = () => {
      if (++ready === 2) A.send(JSON.stringify({ type: "message", clientMessageId: "smoke-" + Date.now(), body: text }));
    };
    for (const s of [A, B]) {
      s.onclose = (e) => end("closed " + e.code);
      s.onmessage = (e) => {
        const f = JSON.parse(e.data);
        if (f.type === "ready") onReady();
        if (s === B && f.type === "message" && f.message.body === text) end("ok");
      };
    }' "$BASE_URL" "$1" "$2"
}
# ws_close_code WS_PATH: the code the server closes the socket with.
ws_close_code() {
  node -e '
    const s = new WebSocket(process.argv[1].replace(/^http/, "ws"));
    s.onclose = (e) => { console.log(e.code); process.exit(0); };
    setTimeout(() => { console.log("open"); process.exit(0); }, 5000);' "$BASE_URL$1"
}

# Phase 11 checks: the visit itself (seeded doctor; needs LiveKit and storage)
if [[ "${SMOKE_PHASE:-0}" -ge 11 ]]; then
  nobody=/api/v1/consultations/00000000-0000-4000-8000-000000000000
  check "a room token needs JWT" 401 POST "$nobody/room-token"
  check "a chat ticket needs JWT" 401 POST "$nobody/chat-ticket"
  check "an unsigned video webhook is 401" 401 POST /api/v1/webhooks/livekit '{"event":"room_started"}'
  [[ "$(ws_close_code "/ws/consultations/00000000-0000-4000-8000-000000000000?ticket=nope")" == 4401 ]] && pass "a socket without a valid ticket closes with 4401" || fail "ticketless socket"

  call POST /api/v1/auth/login "" '{"email":"dr.sharma@amrutam.co.in","password":"AmrutamSecure2026!"}'
  drtok=$(echo "$BODY" | json ".data.tokens?.accessToken")
  if [[ -z "$drtok" ]]; then
    echo "SKIP  the visit: the seeded doctor cannot log in"
  else
    at=$(node -e 'const t=Date.now()+4*6e4;console.log(JSON.stringify({startTime:new Date(t).toISOString(),endTime:new Date(t+18e5).toISOString()}))')
    call POST /api/v1/availability/ "$drtok" "$at"
    expect_code "a slot in four minutes" 201
    slot=$(echo "$BODY" | json ".data.slot.id")
    visitor=$(register visit)
    call POST /api/v1/bookings/ "$visitor" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}"
    visit="/api/v1/consultations/$(echo "$BODY" | json ".data.consultation.id")"
    call POST "$visit/room-token" "$visitor"
    [[ "$CODE" == 409 && "$(echo "$BODY" | json ".errors.reason")" == NOT_CONFIRMED ]] && pass "no call before payment (409)" || fail "unpaid call: $CODE ${BODY:0:160}"
    call POST "$visit/intake" "$visitor" '{"symptoms":"Smoke test cough","duration":"2 days","currentMedicines":[],"allergies":[]}'
    expect_code "the patient sends the intake form" 201
    call POST "$visit/intake" "$visitor" '{"symptoms":"Smoke test cough","duration":"2 days","currentMedicines":[],"allergies":[]}'
    expect_code "only once" 409
    call GET "$visit/intake" "$drtok"
    [[ "$(echo "$BODY" | json ".data.intake.duration")" == "2 days" ]] && pass "the doctor reads it" || fail "intake: $CODE ${BODY:0:160}"
    call POST /api/v1/payments/initiate "$visitor" "{\"consultationId\":\"${visit##*/}\"}"
    sandbox=$(echo "$BODY" | json ".data.sandboxCompleteUrl")
    if [[ -z "$sandbox" ]]; then
      echo "SKIP  call and chat: the server has no sandbox to pay with"
    else
      call POST "$sandbox" "$visitor" '{"outcome":"success"}'
      call POST "$visit/room-token" "$visitor"
      expect_code "the patient gets a room token" 200
      lk=$(echo "$BODY" | json ".data.room.url"); room=$(echo "$BODY" | json ".data.room.token")
      lk_says() { curl -s -o /dev/null -w "%{http_code}" "${lk/#ws/http}/rtc/validate?access_token=$room"; }
      [[ "$(lk_says)" == 200 ]] && pass "the media server accepts it" || fail "room token refused: $(lk_says)"
      call POST "$visit/room-token" "$(register peeper)"
      expect_code "a stranger is 403" 403
      call POST "$visit/chat-ticket" "$visitor"; wa=$(echo "$BODY" | json ".data.path")
      call POST "$visit/chat-ticket" "$drtok"; wb=$(echo "$BODY" | json ".data.path")
      said=$(chat_exchange "$wa" "$wb")
      [[ "$said" == ok ]] && pass "a chat message reaches the other party" || fail "chat: $said"
      [[ "$(ws_close_code "$wa")" == 4401 ]] && pass "a chat ticket works once" || fail "ticket reuse"
      call GET "$visit/messages" "$drtok"
      [[ "$(echo "$BODY" | json ".data.messages[0].seq")" == 1 ]] && pass "and is in the history" || fail "history: $CODE ${BODY:0:160}"
      call PATCH "$visit/status" "$drtok" '{"status":"IN_PROGRESS"}'
      call PATCH "$visit/status" "$drtok" '{"status":"COMPLETED"}'
      expect_code "the doctor completes the visit" 200
      gone=""
      for _ in $(seq 1 50); do gone=$(lk_says); [[ "$gone" == 404 ]] && break; sleep 0.2; done
      [[ "$gone" == 404 ]] && pass "the worker closed the call: the old token is useless" || fail "room still open: $gone"
      call POST "$visit/messages" "$visitor" '{"clientMessageId":"smoke-late-1","body":"too late"}'
      expect_code "no messages after the end" 409
      call GET "$visit" "$drtok"; pid=$(echo "$BODY" | json ".data.consultation.patientId")
      call GET "/api/v1/doctors/me/patients/$pid/history" "$drtok"
      [[ "$(echo "$BODY" | json ".meta.total")" == 1 ]] && pass "the doctor's history with the patient" || fail "patient history: $CODE ${BODY:0:160}"
    fi
  fi
fi

# Phase 12 checks: paper and money (seeded doctor; needs the worker and storage)
if [[ "${SMOKE_PHASE:-0}" -ge 12 ]]; then
  check "the medicine list needs JWT" 401 GET "/api/v1/medicines?q=tulsi"
  check "refunds are for administrators" 401 POST /api/v1/admin/payments/00000000-0000-4000-8000-000000000000/refund '{"reason":"smoke test refund"}'
  check "earnings need JWT" 401 GET /api/v1/doctors/me/earnings/summary
  call GET "/api/v1/prescriptions/verify/00000000-0000-4000-8000-000000000000/$(printf 'a%.0s' {1..64})"
  [[ "$CODE" == 200 && "$(echo "$BODY" | json ".data.verification.valid")" == false ]] && pass "an unknown prescription does not check out (public)" || fail "verify: $CODE ${BODY:0:160}"

  call POST /api/v1/auth/login "" '{"email":"dr.sharma@amrutam.co.in","password":"AmrutamSecure2026!"}'
  drtok=$(echo "$BODY" | json ".data.tokens?.accessToken")
  if [[ -z "$drtok" ]]; then
    echo "SKIP  paper and money: the seeded doctor cannot log in"
  else
    call GET /api/v1/doctors/me/earnings/summary "$drtok"
    before=$(echo "$BODY" | json ".data.earnings.pending")
    at=$(node -e 'const t=Date.now()+3*864e5+Math.floor(Math.random()*864e5/18e5)*18e5;console.log(JSON.stringify({startTime:new Date(t).toISOString(),endTime:new Date(t+18e5).toISOString()}))')
    call POST /api/v1/availability/ "$drtok" "$at"
    slot=$(echo "$BODY" | json ".data.slot.id")
    buyer=$(register money)
    call POST /api/v1/bookings/ "$buyer" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}"
    cid=$(echo "$BODY" | json ".data.consultation.id")
    call POST /api/v1/payments/initiate "$buyer" "{\"consultationId\":\"$cid\"}"
    sandbox=$(echo "$BODY" | json ".data.sandboxCompleteUrl")
    if [[ -z "$sandbox" ]]; then
      echo "SKIP  paper and money: the server has no sandbox to pay with"
    else
      call POST "$sandbox" "$buyer" '{"outcome":"success"}'
      for _ in $(seq 1 50); do
        call GET "/api/v1/payments/consultation/$cid/invoice" "$buyer"
        [[ "$CODE" == 200 ]] && break; sleep 0.2
      done
      number=$(echo "$BODY" | json ".data.invoice.number")
      [[ "$number" =~ ^INV/[0-9]{4}-[0-9]{2}/[0-9]{6}$ ]] && pass "the worker made the invoice ($number)" || fail "invoice: $CODE ${BODY:0:160}"
      pdf=$(curl -s "$(echo "$BODY" | json ".data.invoice.download.url")" | head -c 5)
      [[ "$pdf" == "%PDF-" ]] && pass "its PDF is in storage" || fail "invoice PDF: $pdf"
      call GET /api/v1/payments/my "$buyer"
      [[ "$(echo "$BODY" | json ".data[0].invoiceNumber")" == "$number" ]] && pass "and in the payment history" || fail "history: ${BODY:0:160}"

      call GET "/api/v1/medicines?q=triphla" "$drtok"
      medicine=$(echo "$BODY" | json ".data.medicines[0].name")
      [[ "$medicine" == Triphala* ]] && pass "the medicine search forgives a typo ($medicine)" || fail "medicines: ${BODY:0:160}"
      call PATCH "/api/v1/consultations/$cid/status" "$drtok" '{"status":"IN_PROGRESS"}'
      rx="{\"consultationId\":\"$cid\",\"diagnosis\":\"Smoke test indigestion\",\"medications\":[{\"name\":\"$medicine\",\"dosage\":\"5 g\",\"frequency\":\"Night\",\"durationDays\":7}]}"
      call POST /api/v1/prescriptions/ "$drtok" "$rx"
      first=$(echo "$BODY" | json ".data.prescription.id")
      call POST "/api/v1/prescriptions/$first/amendments" "$drtok" "${rx/\"consultationId\":\"$cid\",/\"reason\":\"Dose made clearer\",}"
      expect_code "the doctor amends the prescription" 201
      call GET /api/v1/prescriptions/my "$buyer"
      [[ "$(echo "$BODY" | json ".data[0].version")" == 2 ]] && pass "the patient sees version 2" || fail "my prescriptions: ${BODY:0:160}"
      CODE=$(curl -s -o "$tmp_body" -w "%{http_code}" -H "authorization: Bearer $buyer" "$BASE_URL/api/v1/prescriptions/$first/pdf")
      [[ "$CODE" == 200 && "$(head -c 5 "$tmp_body")" == "%PDF-" ]] && pass "the old version prints" || fail "prescription PDF: $CODE"
      call PATCH "/api/v1/consultations/$cid/status" "$drtok" '{"status":"COMPLETED"}'
      call GET /api/v1/doctors/me/earnings/summary "$drtok"
      after=$(echo "$BODY" | json ".data.earnings.pending")
      fee=$(echo "$BODY" | json ".data.earnings.platformFeePercent")
      grew=$(node -e 'console.log((Number(process.argv[2])-Number(process.argv[1])).toFixed(2))' "$before" "$after")
      [[ "$grew" != "0.00" && -n "$after" ]] && pass "the visit earned the doctor $grew after a $fee% fee" || fail "earnings: ${BODY:0:160}"
    fi
  fi
fi

# Phase 13 checks: notifications, reviews and admin insight (seeded doctor;
# needs the worker and Mailpit; the admin part needs the Phase 9 admin token)
if [[ "${SMOKE_PHASE:-0}" -ge 13 ]]; then
  check "notifications need JWT" 401 GET /api/v1/notifications
  check "the audit export is for administrators" 401 GET "/api/v1/admin/audit-logs/export?from=2026-01-01T00:00:00Z&to=2026-01-02T00:00:00Z"
  call GET "/api/v1/search/doctors?limit=50"
  sharma=$(echo "$BODY" | json '.data.find(d=>d.lastName==="Sharma")?.id')
  call GET "/api/v1/doctors/$sharma/reviews"
  [[ "$CODE" == 200 && "$(echo "$BODY" | json ".data[0].authorName")" =~ ^[A-Za-z]+\ [A-Z]\.$ ]] && pass "public reviews show a first name and an initial" || fail "reviews: $CODE ${BODY:0:160}"

  call POST /api/v1/auth/login "" '{"email":"dr.sharma@amrutam.co.in","password":"AmrutamSecure2026!"}'
  drtok=$(echo "$BODY" | json ".data.tokens?.accessToken")
  if [[ -z "$drtok" ]]; then
    echo "SKIP  notifications and reviews: the seeded doctor cannot log in"
  else
    at=$(node -e 'const t=Date.now()+4*864e5+Math.floor(Math.random()*864e5/18e5)*18e5;console.log(JSON.stringify({startTime:new Date(t).toISOString(),endTime:new Date(t+18e5).toISOString()}))')
    call POST /api/v1/availability/ "$drtok" "$at"
    slot=$(echo "$BODY" | json ".data.slot.id")
    reviewer=$(register review)
    call PATCH /api/v1/notifications/preferences "$reviewer" '{"timeZone":"Europe/London"}'
    [[ "$(echo "$BODY" | json ".data.preferences.timeZone")" == Europe/London ]] && pass "the patient sets a time zone for messages" || fail "preferences: $CODE ${BODY:0:160}"
    call POST /api/v1/bookings/ "$reviewer" "{\"slotId\":\"$slot\",\"consultationType\":\"VIDEO\"}"
    cid=$(echo "$BODY" | json ".data.consultation.id")
    call POST /api/v1/payments/initiate "$reviewer" "{\"consultationId\":\"$cid\"}"
    sandbox=$(echo "$BODY" | json ".data.sandboxCompleteUrl")
    if [[ -z "$sandbox" ]]; then
      echo "SKIP  notifications and reviews: the server has no sandbox to pay with"
    else
      call POST "$sandbox" "$reviewer" '{"outcome":"success"}'
      for _ in $(seq 1 50); do
        call GET /api/v1/notifications/unread-count "$reviewer"
        [[ "$(echo "$BODY" | json ".data.unread")" -ge 2 ]] 2>/dev/null && break; sleep 0.2
      done
      call GET /api/v1/notifications "$reviewer"
      kinds=$(echo "$BODY" | json '.data.map(n=>n.type).sort().join(",")')
      [[ "$kinds" == "BOOKING_CONFIRMED,PAYMENT_RECEIPT" ]] && pass "the worker put the confirmation and receipt in the inbox" || fail "inbox: $kinds ${BODY:0:160}"
      call GET /api/v1/notifications "$drtok"
      [[ "$(echo "$BODY" | json '.data.some(n=>n.type==="BOOKING_RECEIVED"&&n.data.consultationId==="'"$cid"'")')" == true ]] && pass "the doctor hears of the booking" || fail "doctor inbox: ${BODY:0:160}"
      me=$(curl -s -H "authorization: Bearer $reviewer" "$BASE_URL/api/v1/auth/me" | json ".data.user.email")
      mails=$(node -e '
        const [base, to] = process.argv.slice(1);
        (async () => {
          for (let i = 0; i < 50; i++) {
            const q = encodeURIComponent("to:\"" + to + "\"");
            const found = await (await fetch(base + "/api/v1/search?query=" + q)).json();
            const subjects = found.messages.map((m) => m.Subject).sort();
            if (subjects.includes("Payment received") && subjects.includes("Your consultation is booked")) return console.log("both");
            await new Promise((r) => setTimeout(r, 200));
          }
          console.log("missing");
        })().catch(() => console.log("error"));' "$MAILPIT_URL" "$me")
      [[ "$mails" == both ]] && pass "the booking and receipt emails were delivered" || fail "emails: $mails"
      call POST /api/v1/notifications/read-all "$reviewer"
      [[ "$(echo "$BODY" | json ".data.marked")" -ge 2 ]] 2>/dev/null && pass "read all" || fail "read all: ${BODY:0:160}"

      call POST "/api/v1/consultations/$cid/review" "$reviewer" '{"rating":5}'
      expect_code "no review before the visit" 409
      call PATCH "/api/v1/consultations/$cid/status" "$drtok" '{"status":"IN_PROGRESS"}'
      call PATCH "/api/v1/consultations/$cid/status" "$drtok" '{"status":"COMPLETED"}'
      call POST "/api/v1/consultations/$cid/review" "$reviewer" '{"rating":4,"comment":"Smoke test review"}'
      expect_code "the patient reviews the visit" 201
      rid=$(echo "$BODY" | json ".data.review.id")
      call POST "/api/v1/consultations/$cid/review" "$reviewer" '{"rating":1}'
      expect_code "only once" 409
      call PATCH "/api/v1/reviews/$rid" "$reviewer" '{"rating":5}'
      expect_code "and changes it" 200
      call GET "/api/v1/doctors/$sharma"
      [[ "$(echo "$BODY" | json ".data.doctor.totalReviews")" -ge 2 ]] 2>/dev/null && pass "the rating counts it ($(echo "$BODY" | json ".data.doctor.rating"))" || fail "rating: ${BODY:0:160}"
      today=$(date -u +%Y-%m-%d)
      call GET "/api/v1/doctors/me/earnings/timeseries?from=$today&to=$today&timeZone=UTC" "$drtok"
      [[ "$(echo "$BODY" | json ".data.series.totals.consultations")" -ge 1 ]] 2>/dev/null && pass "the doctor's earnings today" || fail "earnings series: $CODE ${BODY:0:160}"

      if [[ -z "${admtok:-}" ]]; then
        echo "SKIP  admin insight: no MFA-verified admin token from the Phase 9 checks"
      else
        call POST "/api/v1/admin/reviews/$rid/hide" "$admtok" '{"reason":"Smoke test moderation"}'
        expect_code "an admin hides the review" 200
        call GET "/api/v1/admin/analytics/timeseries?from=$today&to=$today&timeZone=UTC" "$admtok"
        [[ "$(echo "$BODY" | json ".data.series.buckets[0].payments")" -ge 1 ]] 2>/dev/null && pass "today's payments in the time series" || fail "time series: $CODE ${BODY:0:160}"
        from=$(node -e 'console.log(new Date(Date.now()-36e5).toISOString())')
        to=$(node -e 'console.log(new Date(Date.now()+6e4).toISOString())')
        CODE=$(curl -s -o "$tmp_body" -w "%{http_code}" -H "authorization: Bearer $admtok" "$BASE_URL/api/v1/admin/audit-logs/export?from=$from&to=$to&action=REVIEW_HIDDEN")
        [[ "$CODE" == 200 && "$(head -c 13 "$tmp_body")" == "timestamp,id," ]] && grep -q "$rid" "$tmp_body" && pass "the audit export has the moderation" || fail "audit export: $CODE $(head -c 160 "$tmp_body")"
      fi
    fi
  fi
fi

echo
if [[ $failures -eq 0 ]]; then echo "Smoke: all checks passed"; else echo "Smoke: $failures check(s) failed"; fi
exit $failures
