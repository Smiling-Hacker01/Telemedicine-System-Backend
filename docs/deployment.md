# Production Deployment Guide

This guide puts the whole system on one Linux server with Docker Compose: the API, the job worker, PostgreSQL, Redis, LiveKit, the web app and Caddy for HTTPS. Files are stored in S3 or Cloudflare R2, email goes through Brevo and payments through Razorpay. None of those three runs on the server.

```
Internet ──► Caddy (:80, :443) ──┬─ app.example.com  → web (Next.js, :3001)
                                 ├─ api.example.com  → app (API, :3000)
                                 └─ live.example.com → livekit (:7880)
             LiveKit media ◄──── 7881/tcp, 7882/udp
Internal only: postgres, redis, worker, migrate (runs once per deploy)
External: S3 / R2 (files), Brevo (email), Razorpay (payments)
```

The files involved:

| File | Purpose |
| :--- | :--- |
| [docker-compose.prod.yml](../docker-compose.prod.yml) | Every service, wired together; nothing secret in it |
| [.env.production.example](../.env.production.example) | Every setting to fill in; copy it to `.env.production` (git-ignored) |
| [deploy/Caddyfile](../deploy/Caddyfile) | HTTPS for the three addresses |
| [Dockerfile](../Dockerfile) | One image for the API, the worker, migrations and `create-admin` |
| The frontend repository's `Dockerfile` | The web app image; `NEXT_PUBLIC_` values are build arguments |

---

## 1. Server, DNS and firewall

- A server running Ubuntu 24.04 with at least 4 GB of RAM (8 GB is more comfortable) and 2 vCPUs.
- Three DNS `A` records pointing at its IP address: `app`, `api` and `live` under your domain. They must resolve before the first start, because Caddy requests the certificates then.
- Docker Engine with the Compose plugin: `curl -fsSL https://get.docker.com | sh`.
- Firewall:

  ```bash
  sudo ufw allow 22/tcp
  sudo ufw allow 80/tcp
  sudo ufw allow 443/tcp
  sudo ufw allow 443/udp
  sudo ufw allow 7881/tcp
  sudo ufw allow 7882/udp
  sudo ufw enable
  ```

  Nothing else is published. PostgreSQL, Redis, the API and the web app are reachable only inside Docker's network.

## 2. Check out both repositories side by side

```bash
sudo mkdir -p /srv/divish && sudo chown "$USER" /srv/divish && cd /srv/divish
git clone https://github.com/Smiling-Hacker01/Telemedicine-System-Backend.git backend
git clone https://github.com/Smiling-Hacker01/Telemedicine-Frontend.git frontend
```

Deploy from `main` in both. The compose file builds the web app from `../frontend`; set `FRONTEND_DIR` if it lives elsewhere.

## 3. Outside services

**File storage (Cloudflare R2 or AWS S3)**

1. Create a private bucket named `divish-files`. Do not make it public: downloads use signed links.
2. Create an access key that can only reach this bucket.
3. Add a CORS rule. Browsers upload straight to the bucket with a presigned PUT URL (signed for the file's exact type and size) and download with signed GET links:

   ```json
   [
     {
       "AllowedOrigins": ["https://app.example.com"],
       "AllowedMethods": ["GET", "PUT"],
       "AllowedHeaders": ["content-type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

4. For R2, set `S3_ENDPOINT` and `S3_PUBLIC_ENDPOINT` to `https://<account-id>.r2.cloudflarestorage.com`, `S3_REGION=auto` and `S3_FORCE_PATH_STYLE=true`. For AWS, leave both endpoints unset and set the bucket's region.

**Email (Brevo)**

1. In Brevo, open *Senders, domains & dedicated IPs* and add your domain. Publish the DKIM and DMARC records it shows, and keep an SPF record that includes Brevo. Without them, mail lands in spam or is refused.
2. Add the sender address you will use in `MAIL_FROM`, for example `no-reply@example.com`.
3. Under *SMTP & API → API keys*, create a key and put it in `BREVO_API_KEY`. Set `EMAIL_PROVIDER=brevo`.
4. If you restrict API keys to known IP addresses in Brevo, add the server's address.

How failures are handled: a message Brevo refuses (status 400, for example an invalid recipient) goes to the dead-letter queue straight away. A wrong or blocked key, no credits left, a rate limit or an outage is retried with backoff (`JOB_MAX_ATTEMPTS`).

**Payments (Razorpay)**

1. Start with test-mode keys: `PAYMENT_PROVIDER=razorpay`, `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`.
2. Under *Settings → Webhooks*, add `https://api.example.com/api/v1/payments/webhook` with a secret you generate. The same secret goes in `RAZORPAY_WEBHOOK_SECRET`.
3. Subscribe to `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed` and the `payment.dispute.*` events.
4. Switch to live keys, and a live webhook with its own secret, only after a test booking, payment and refund have gone through end to end.

**Video calls**

The compose file runs LiveKit on the server. To use LiveKit Cloud instead, remove the `livekit` service, the `live` DNS record and its Caddy block. Then set `LIVEKIT_URL` and `LIVEKIT_PUBLIC_URL` (in the `app` and `worker` environment) and the key pair to the Cloud project's values, and add the webhook `https://api.example.com/api/v1/webhooks/livekit` in the Cloud console.

## 4. Settings

```bash
cd /srv/divish/backend
cp .env.production.example .env.production
chmod 600 .env.production
```

Fill in every value. Generate each secret separately; start-up fails if two of them are equal:

```bash
openssl rand -hex 24      # POSTGRES_PASSWORD (hex: it goes into a URL)
openssl rand -hex 32      # DATA_ENCRYPTION_KEY, MFA_ENCRYPTION_KEY (one each)
openssl rand -base64 48   # every other secret (one each)
```

> **Back up `DATA_ENCRYPTION_KEY` and `MFA_ENCRYPTION_KEY`** in a password manager, apart from the server. Without them, consultation notes and admins' two-step sign-in secrets cannot be read again, even from a database backup.

The compose file derives these from the three domain names, so do not set them yourself: `DATABASE_URL`, `REDIS_URL`, `APP_PUBLIC_URL`, `API_PUBLIC_URL`, `CORS_ORIGIN`, `LIVEKIT_URL` and `LIVEKIT_PUBLIC_URL`. The same goes for the web app's `API_BASE_URL`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_WS_BASE_URL`, `CSP_CONNECT_ORIGINS` and `SESSION_COOKIE_SECURE=true`.

The API refuses to start in production when a public address is not `https://`, when `LIVEKIT_PUBLIC_URL` is not `wss://`, when Razorpay or Brevo is chosen without its keys, or when `INVOICE_GST_PERCENT` is above 0 without `INVOICE_GSTIN`. The log line names the setting.

## 5. First start

```bash
cd /srv/divish/backend
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
docker compose --env-file .env.production -f docker-compose.prod.yml ps
```

To save typing, define an alias:

```bash
alias dc='docker compose --env-file /srv/divish/backend/.env.production -f /srv/divish/backend/docker-compose.prod.yml'
```

The order on every start is: PostgreSQL and Redis become healthy, then `migrate` applies pending migrations (`prisma migrate deploy`) and exits, then the API and worker start, then the web app and Caddy. If a migration fails, the API and worker do not start. Read the failure with `dc logs migrate`.

Never run `npm run db:seed` in production: it creates demo accounts with a published password.

## 6. The first administrator

Public sign-up offers only patient and doctor accounts. Create an admin on the server:

```bash
dc exec app node dist/cli/create-admin.js \
  --email you@example.com --first-name Asha --last-name Rao
```

The command asks for the password twice without showing it. It needs at least 12 characters, with upper and lower case letters, a digit and a symbol. It never takes the password from an argument, which would leave it in shell history. When standard input is not a terminal, its first line is the password, which suits automation (`dc exec -T app ...`). The command refuses an address that already has an account, and records `ADMIN_ACCOUNT_CREATED` in the audit log.

Then sign in at `https://app.example.com/sign-in`. Every admin page stays locked until two-step sign-in is set up at `/admin/security`. Scan the QR code with an authenticator app and store the recovery codes offline.

## 7. Checks after a deploy

```bash
curl -s https://api.example.com/healthz     # {"status":"UP",...}
curl -s https://api.example.com/readyz      # database and redis HEALTHY
curl -sI https://app.example.com            # 200 with Strict-Transport-Security
dc logs --tail=50 app worker
```

`/metrics` is answered with 404 through Caddy. Prometheus should scrape `app:3000/metrics` from inside the Docker network with `Authorization: Bearer $METRICS_TOKEN` (see [operations.md](operations.md)).

Then go through the main journeys by hand once:

1. A patient signs up, and the verification email arrives with a link to `app.example.com`.
2. A doctor completes their profile and asks for verification; an admin approves it.
3. The doctor publishes times; the patient books one and pays with a Razorpay test card; the invoice appears.
4. A video call between two different networks (for example mobile data and Wi-Fi), and chat.
5. A prescription, then its QR code checked from a phone.
6. An admin refund.

`scripts/smoke/smoke.sh` needs Mailpit and the seed data, so it is for development and CI, not production.

## 8. Releasing a new version

Changes reach `main` through `deploy → staging → main` with every check green ([ci-cd-branch-protection.md](ci-cd-branch-protection.md)). Then, on the server:

```bash
cd /srv/divish/frontend && git pull --ff-only origin main
cd /srv/divish/backend && git pull --ff-only origin main
dc up -d --build
```

This rebuilds the images, applies new migrations before the new API starts, and replaces the containers. Back up the database first when a release contains migrations. Changing `APP_DOMAIN` or `API_DOMAIN` needs this same command, because the web app's public addresses are fixed when it is built.

The web app keeps one process: its token refresh is coordinated inside that process (ADR-3 in the frontend architecture document). Do not scale `web` beyond one replica without adding a shared lock first.

## 9. Backups

The database holds everything except files, which are in the bucket.

```bash
# Nightly, e.g. from cron at 02:30
dc exec -T postgres pg_dump -U divish_user -Fc divish_telemedicine > /srv/backups/divish-$(date +%F).dump
```

Copy each dump off the server (to a different bucket or provider), keep at least 30 days, and restore one into a scratch database every month to prove the backups work:

```bash
createdb -h <scratch-host> divish_restore_check
pg_restore -h <scratch-host> -d divish_restore_check --no-owner divish-YYYY-MM-DD.dump
```

Enable versioning or object lock on the file bucket if your provider offers it.

## 10. Monitoring

- **Uptime**: an external monitor on `https://api.example.com/readyz` and `https://app.example.com`.
- **Errors**: set `SENTRY_DSN`. 5xx responses and dead-lettered jobs are reported, scrubbed of personal and health data.
- **Metrics and alerts**: [operations.md](operations.md).
- **Disk**: Docker logs and PostgreSQL grow. Set log rotation in `/etc/docker/daemon.json` (`"log-opts": {"max-size": "20m", "max-file": "5"}`).

## 11. Troubleshooting

| Symptom | Likely cause |
| :--- | :--- |
| `app` exits at start with `Invalid environment configuration` | A missing or invalid setting; the log names it |
| `app` and `worker` never start | `migrate` failed: `dc logs migrate` |
| Caddy logs certificate errors | DNS does not point at the server yet, or ports 80/443 are closed |
| Emails never arrive | `dc logs worker`: a Brevo status 401/403 means the key or its IP restriction; 400 means the message was refused (it is in the dead-letter queue) |
| Calls connect but show no video | 7881/tcp or 7882/udp closed on the firewall or the cloud provider's security group |
| Uploads fail in the browser | The bucket's CORS rule does not list the app's origin |
| Payments stay pending | The Razorpay webhook URL or secret is wrong; Razorpay's dashboard shows the delivery attempts |
