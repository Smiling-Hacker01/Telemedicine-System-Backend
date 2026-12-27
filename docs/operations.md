# Divish Telemedicine Backend — Operations & Observability Runbook

**Environment Target:** Production Kubernetes / ECS / Container Cluster  
**Platform SRE Guide:** Telemedicine Operations, Metrics, Alerting & Incident Response

---

## 1. Observability Architecture Overview

The Divish Telemedicine Backend exposes a three-pillar observability framework:
1. **Metrics**: Prometheus instrumentation via the `/metrics` endpoint, collecting standard runtime statistics and custom domain counters and histograms. Scrapes must send `Authorization: Bearer $METRICS_TOKEN`; without a configured token, `/metrics` returns `404` in production. The `route` label is the route pattern (`/api/v1/doctors/:id`), or `UNMATCHED` for unknown URLs, so label cardinality is bounded by the route table. Example scrape config:

   ```yaml
   scrape_configs:
     - job_name: divish-backend
       metrics_path: /metrics
       authorization:
         type: Bearer
         credentials_file: /etc/prometheus/divish-metrics-token
       static_configs:
         - targets: ["divish-backend:3000"]
   ```
2. **Logs**: Structured JSON logging powered by Pino with automatic sensitive field redaction (`[REDACTED]`) and distributed correlation tracing (`X-Correlation-Id`).
3. **Probes**: Kubernetes-native liveness (`/healthz`) and readiness (`/readyz`) probes verifying upstream database and Redis cluster connectivity.

```mermaid
graph LR
    App[Divish Telemedicine Backend Instance] -->|GET /healthz| KubeletLive[K8s Liveness Probe]
    App -->|GET /readyz| KubeletReady[K8s Readiness Probe]
    App -->|GET /metrics| PromScraper[Prometheus Server]
    App -->|stdout JSON Logs| FluentBit[FluentBit / Vector Agent]
    
    FluentBit --> Loki[Grafana Loki / Elasticsearch]
    PromScraper --> Grafana[Grafana Dashboards & Alertmanager]
```

---

## 2. Health & Readiness Probes

### Liveness Probe (`GET /healthz`)
- **Purpose**: Checks whether the Node.js event loop and HTTP server are responsive.
- **Response**: `200 OK`
```json
{
  "status": "UP",
  "uptimeSeconds": 1420.45,
  "timestamp": "2026-10-19T16:45:00.000Z"
}
```

### Readiness Probe (`GET /readyz`)
- **Purpose**: Verifies that active connections to PostgreSQL (`SELECT 1`) and Redis (`PING`) are healthy before routing traffic.
- **Success Response**: `200 OK`
```json
{
  "status": "READY",
  "timestamp": "2026-10-19T16:45:00.000Z",
  "dependencies": {
    "database": "HEALTHY",
    "redis": "HEALTHY"
  }
}
```
- **Failure Response**: `503 Service Unavailable` (K8s immediately stops routing ingress traffic until recovery).

---

## 3. Prometheus Metrics Catalog

| Metric Name | Type | Labels | Description / SLA Alert Rule |
| :--- | :--- | :--- | :--- |
| `divish_http_request_duration_seconds` | Histogram | `method`, `route`, `status_code` | Latency distribution of HTTP requests. Alert if p95 > 200ms on reads or > 500ms on writes for 5 minutes. |
| `divish_consultation_bookings_total` | Counter | `status` | Cumulative consultation bookings created. Tracks booking volume. |
| `divish_prescriptions_issued_total` | Counter | None | Cumulative digital prescriptions issued by doctors. |
| `divish_payment_transactions_total` | Counter | `status`, `provider` | Payment webhook outcomes (`PAYMENT_SUCCESS`, `REFUND_PROCESSED`, `REFUND_FAILED`, `DISPUTE_UPDATED`, ...). |
| `divish_chat_connections` | Gauge | None | Open chat sockets on this instance. |
| `divish_chat_messages_total` | Counter | None | Chat messages stored. |
| `divish_active_availability_slots` | Gauge | None | Real-time gauge of open availability slots across all doctors. |
| `divish_nodejs_heap_size_used_bytes` | Gauge | None | Node.js V8 memory utilization. Alert if > 85% of container limit. |

### Key Prometheus Query Examples

```promql
# 1. 95th Percentile Read Latency (SLA: < 200ms)
histogram_quantile(0.95, sum(rate(divish_http_request_duration_seconds_bucket{method="GET"}[5m])) by (le)) * 1000

# 2. 95th Percentile Write Latency (SLA: < 500ms)
histogram_quantile(0.95, sum(rate(divish_http_request_duration_seconds_bucket{method=~"POST|PATCH|PUT"}[5m])) by (le)) * 1000

# 3. Overall HTTP Error Rate Percentage
(sum(rate(divish_http_request_duration_seconds_count{status_code=~"5.."}[5m])) / sum(rate(divish_http_request_duration_seconds_count[5m]))) * 100

# 4. Hourly Booking Rate
sum(increase(divish_consultation_bookings_total[1h]))
```

---

## 4. Incident Response Runbooks

### Runbook 1: PostgreSQL Connection Pool Saturation
- **Symptom**: `/readyz` returns 503; logs report `PrismaClientInitializationError: Timed out fetching a new connection from the connection pool`.
- **Diagnosis**:
  1. Inspect active connections:
     ```sql
     SELECT count(*), state FROM pg_stat_activity GROUP BY state;
     ```
  2. Check for long-running idle transactions:
     ```sql
     SELECT pid, now() - xact_start AS duration, query FROM pg_stat_activity WHERE state <> 'idle' ORDER BY duration DESC;
     ```
- **Remediation**:
  1. Increase `DATABASE_POOL_MAX` in environment variables if database memory permits.
  2. Enable PgBouncer connection pooler in transaction pooling mode.
  3. Terminate stuck transaction: `SELECT pg_terminate_backend(<pid>);`

### Runbook 2: High Rate of Booking Concurrency Conflicts (HTTP 409)
- **Symptom**: Spike in 409 Conflict responses on `POST /api/v1/bookings`.
- **Diagnosis**: Multiple patients are attempting to reserve the exact same doctor slot simultaneously (e.g. celebrity Ayurvedic doctor campaign).
- **Remediation**:
  - This is expected system behavior protecting data integrity (zero double-booking).
  - Verify client application is handling 409 by prompting the patient with alternative adjacent slots.
  - Scale doctor availability by encouraging doctors to open additional parallel consultation slots.

### Runbook 3: Payment Webhook Signature Failures (HTTP 401)
- **Symptom**: Webhook handler returns 401 Unauthorized for incoming payment provider calls.
- **Diagnosis**:
  1. Verify if `PAYMENT_WEBHOOK_SECRET` has been rotated recently.
  2. Inspect raw webhook payload for encoding/newline discrepancies.
- **Remediation**:
  - Re-synchronize the webhook signing secret with the payment provider portal.
  - Check correlation ID logs in Grafana Loki: `{app="divish"} |= "Invalid webhook signature"`.

### Runbook 4: Background Jobs Failing or Not Running
- **Symptom**: emails or SMS not arriving; unpaid bookings not expiring; `Job gave up` log lines; Sentry events tagged `job`.
- **Model**: the API enqueues on the BullMQ queue `divish-jobs` (Redis keys `${REDIS_KEY_PREFIX}bull:divish-jobs:*`); one or more worker processes (`node dist/worker.js`) run the jobs. A job is retried `JOB_MAX_ATTEMPTS` times with exponential backoff (5 s, 10 s, 20 s, ...). A bad payload, a refused recipient or another 4xx outcome fails at once. A job that gives up stays in the queue's failed set (the dead letters) for 7 days; completed jobs are kept for 1 hour.
- **Diagnosis**:
  1. Is a worker running? Its log shows `Job worker started`; recurring schedules exist: `redis-cli KEYS "divish:bull:divish-jobs:repeat:*"` → `bookings.maintenance`, `files.cleanup`, `auth.tokens.cleanup`, `availability.generate`.
  2. Backlog and dead letters: `redis-cli LLEN divish:bull:divish-jobs:wait`, `redis-cli ZCARD divish:bull:divish-jobs:failed`.
  3. Why a job failed: `redis-cli HGET divish:bull:divish-jobs:<jobId> failedReason` (payloads may hold an email address or phone number, and verification or password-reset emails hold a live link until it expires: treat Redis as sensitive).
- **Remediation**:
  - Start or scale workers (they share the queue; schedules are created once whatever the number of workers).
  - SMTP down: fix the server; failed jobs can be retried from code (`(await queue.getJob(id)).retry()`) once it is back.
  - Stopping: send SIGTERM; the worker finishes running jobs, then exits.

### Runbook 5: File Uploads Failing
- **Flow**: `POST /api/v1/files/uploads` → the client PUTs the file straight to object storage at the returned URL, with the returned headers → `POST /api/v1/files/:id/complete` checks size and content type (magic bytes) → `READY`. Downloads are 5-minute signed links issued after an access check and audited (`FILE_DOWNLOAD_URL_ISSUED`).
- **Symptoms and causes**:
  - `503 SERVICE_UNAVAILABLE` from the files API: object storage unreachable or slow (connect timeout 5 s, request timeout 30 s, 3 attempts). Check `S3_ENDPOINT` and the storage service.
  - Storage answers `403` to the upload: the URL expired (`FILE_UPLOAD_URL_TTL_SEC`), or the request differs from what was signed: another key, another `Content-Type`, or a size other than the declared `sizeBytes`.
  - Storage answers `400` to the upload and the URL carries `x-amz-checksum`: the URL was signed by a client without `requestChecksumCalculation: "WHEN_REQUIRED"`.
  - A browser upload fails before reaching storage: the bucket's CORS rule must allow `PUT` and the `content-type` header from the web app's origin.
  - `409 UPLOAD_INCOMPLETE` on complete: the file never reached storage. `422 FILE_REJECTED`: the bytes are not the declared type (the object is deleted).
  - `429` on start: the user has 20 unfinished uploads; they expire after `FILE_PENDING_TTL_MIN`.
- **Housekeeping**: the `files.cleanup` job (every 5 minutes) deletes objects of uploads left unfinished; a row whose object cannot be deleted stays `PENDING` and is retried. In production, also give the bucket a lifecycle rule as a backstop, block public access, and grant the app only object read/write/delete (no bucket administration).

### Runbook 6: Error Reports (Sentry)
- Off unless `SENTRY_DSN` is set. Only server faults are reported: 5xx responses (tagged with the route pattern, method and correlation id, user by id only) and jobs that gave up.
- Events carry no request body, query string, cookies or credentials; messages are cut to their first line (database errors can quote data). Find the full context in the logs by correlation id.

### Runbook 7: Accounts and Doctor Verification
- **"I never got the email"**: check the worker and SMTP (Runbook 4). A signed-in user can call `POST /api/v1/auth/verify-email/resend` (one per minute, 5 per hour). Only the newest link works. Links open `APP_PUBLIC_URL`.
- **Locked out**: `POST /api/v1/admin/users/:id/unlock`, or the user resets their password, which also clears the lockout.
- **Lost authenticator and recovery codes**: `POST /api/v1/admin/users/:id/reset-mfa` with a code from the administrator's own authenticator. Confirm the person's identity first. Every session ends.
- **Suspected account takeover**: `POST /api/v1/admin/users/:id/deactivate` ends every session at once.
- **Only administrator lost MFA**: no API path exists by design (an administrator can't reset themselves). Keep at least two active administrators.
- **Doctor verification**: `GET /api/v1/admin/verification-requests` lists what is waiting, oldest first; open documents with `GET /api/v1/files/:id/download`. A `409` on approve that mentions the licence number means it changed after submission: reject the request so the doctor can submit again.
- Every action above needs a `reason` (approval: an optional `note`) and is in `/api/v1/admin/audit-logs`.

### Runbook 8: Schedule Templates and Slots
- **Model**: `availability.generate` runs daily and logs `Schedule template run` with the number of doctors, failures and slots. It keeps 14 days of slots open, so a missed day is harmless.
- **A doctor has no new slots**: check that a worker is running (Runbook 4), that the account is active, and that the template's effective dates cover the period. Changing the template (`PATCH /availability/templates/:id`) also applies it at once.
- **The job is in the dead letters**: `Could not generate slots` in the worker log names each doctor that failed; the others were done. Running it again is safe.
- **A slot is missing on one day**: the doctor cancelled it (`availability_slots."cancelledAt"` is set), or it overlaps another slot. Creating the slot by hand re-opens it.
- **Changing the specialties catalogue**: add a migration, then `redis-cli DEL "divish:specialties:v1"` (or wait for `CACHE_DEFAULT_TTL_SEC`).
- **Deactivating a doctor** hides them and stops new bookings at once. Their existing bookings stay: list them with `GET /admin/bookings?doctorId=` and cancel them, which refunds the patients.

### Runbook 9: Calls and Chat
- **LiveKit settings the API relies on**: `room.auto_create: false` (otherwise an old token could re-open a finished call), and a webhook to `https://<api>/api/v1/webhooks/livekit` signed with the key in `LIVEKIT_API_KEY`. The development file is `docker/livekit/livekit.yaml`; generate new keys for production.
- **`503` on `room-token`**: the API can't reach `LIVEKIT_URL`; the log says `Could not open a call`.
- **Clients get a token but can't connect**: check `LIVEKIT_PUBLIC_URL` and that the media ports (7881/tcp, 7882/udp) are open. LiveKit answers `404` when the room is closed.
- **Consultations don't start by themselves**: LiveKit's webhook isn't arriving. Look for `Rejected a video webhook` (wrong secret) and for new rows in `consultation_call_events`. The doctor can start a consultation by hand meanwhile.
- **A call stays open after the consultation ended**: the `video.room.close` job failed or no worker is running (Runbook 4). An empty room closes itself after 10 minutes.
- **Who was there?** (no-show disputes): `SELECT type, "participantId", "occurredAt" FROM consultation_call_events WHERE "consultationId" = '...' ORDER BY "occurredAt"`.
- **Load balancer**: allow WebSocket upgrades on `/ws/` and an idle timeout above 30 seconds. No sticky sessions are needed. Don't log query strings on `/ws/`: they carry a ticket (single use, 30 seconds).

**Chat socket protocol** (`/ws/consultations/:id?ticket=...`, JSON text frames):

| From the client | Meaning |
| :--- | :--- |
| `{ "type": "message", "clientMessageId", "body" }` | Send. Use a new id (8-64 letters, digits, `-`, `_`) per message, and the same id when resending |
| `{ "type": "typing", "isTyping" }` | Shown to the other party, not stored |
| `{ "type": "ping" }` | Answered with `pong` |

| From the server | Meaning |
| :--- | :--- |
| `ready` (`status`, `lastSeq`) | Connected; fetch `/messages?after=<your last seq>` if behind |
| `ack` (`clientMessageId`, `message`) | Your message is stored |
| `message` (`message`) | A new message, your own included; order by `seq` |
| `typing`, `status`, `attachment` | The other party is typing; the consultation changed; a file was shared |
| `resync` | Events may have been missed: fetch `/messages?after=<your last seq>` |
| `error` (`code`, `message`, `clientMessageId`) | That frame was refused; the socket stays open |

| Close code | Meaning |
| :--- | :--- |
| 4401 | Ticket invalid, used or expired, or signed out: get a new ticket |
| 4409 / 4410 | The consultation is not open / is over |
| 4429 | Too many sockets or frames |
| 1009 | A frame was over 32 KB |
| 1001 / 1013 | The server is restarting / live chat is unavailable: reconnect with a new ticket |

### Runbook 10: Payments, Refunds and Payouts
- **Switching to Razorpay**: set `PAYMENT_PROVIDER=razorpay` and the three `RAZORPAY_*` settings, and in Razorpay's dashboard send `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed` and `payment.dispute.*` to `https://<api>/api/v1/payments/webhook`. Payments made before the switch are refunded through the mock (development only).
- **A refund failed** (log `A refund failed and needs an administrator`, audit `PAYMENT_REFUND_FAILED`): nothing retries it. Read `failureReason` in `GET /admin/payments?patientId=...`, fix the cause, then ask again with `POST /admin/payments/:id/refund` and a **new** Idempotency-Key.
- **A refund stays PENDING**: not yet sent means the worker is down (Runbook 4); the sweep sends it within 5 minutes once it runs. Sent without an answer: the sweep asks the provider after a day.
- **`More went back to the patient than they paid`** in the log: a dispute was lost while a refund was being paid. The books stop at the price; ask the provider to recover the difference.
- **Invoice missing** (`409 INVOICE_NOT_READY` for minutes): the worker or object storage is down (Runbooks 4 and 5); the sweep makes it afterwards. Numbers are never reused or skipped: `SELECT "financialYear", "lastNumber" FROM invoice_counters`.
- **Paying doctors**: `GET /admin/payouts/balances` lists what each doctor is owed. Transfer it, then record it with `POST /admin/payouts` (`doctorId`, the exact `amount`, the bank reference). `409 PAYOUT_MISMATCH` means a refund or a new earning came in since you looked: the reply says the current figure. A negative balance (refunds after a payout) is recovered from later earnings.
- **A prescription QR code says "Not a valid prescription"**: check `API_PUBLIC_URL` (it is printed on every PDF), then whether the record was altered: `SELECT action, "createdAt" FROM audit_logs WHERE "resourceId" = '...' AND action LIKE 'PRESCRIPTION_%'`.

### Runbook 11: Notifications, Reminders and Reviews
- **Nobody gets booking emails or reminders**: the worker is down or cannot reach Redis (Runbook 4). Notices are written by the worker, so the in-app inbox stays empty too. Once it runs, the 10-minute sweep re-plans the next day's reminders (one at most 30 minutes late still goes) and queues receipts and confirmations of the last day that are missing. Older ones are not sent late.
- **In-app notices arrive but no email**: check the user's preferences (`notification_preferences`), then Mailpit or the SMTP relay. `emailQueuedAt` on the notice says the email job was queued; its result is in the job queue (Runbook 4).
- **A user says they got a reminder for a cancelled booking**: they cannot from the server: a reminder checks the booking when it runs. Look for the notice: `SELECT type, "createdAt", data FROM notifications WHERE "userId" = '...' ORDER BY "createdAt" DESC`.
- **Text reminders**: off unless the user turns them on, and only with a phone number. SMS still goes through the development adapter until a provider is chosen.
- **A doctor's rating looks wrong**: it is recomputed from the visible reviews on every change. To check: `SELECT round(avg(rating), 2), count(*) FROM reviews WHERE "doctorId" = '...' AND "hiddenAt" IS NULL`. A review with personal details or abuse in it: `POST /admin/reviews/:id/hide` with a reason; the text is kept for the record.
- **Exporting the audit log**: `GET /admin/audit-logs/export?from=...&to=...` (at most 366 days; filters `outcome`, `action`, `resourceType`, `actorId`). It streams, so a large range is fine; each export is itself audited as `ADMIN_AUDIT_LOG_EXPORTED`.
