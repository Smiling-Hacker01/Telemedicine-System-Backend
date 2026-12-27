# Deploying the Backend on Render's Free Plan

This guide runs the backend on free plans only. The parts:

| Part | Service | Free-plan limit that matters |
| :--- | :--- | :--- |
| API, job worker, migrations | Render web service (free) | Sleeps after 15 minutes without requests; waking takes about a minute. 512 MB RAM, 0.1 CPU. Free instance hours are shared by every free service in the workspace (750 a month at the time of writing). |
| Job queue | Render Key Value (free) | 25 MB, 50 connections, no persistence: a restart loses queued jobs. |
| Database | Neon (free) | 1 GB per project; the database sleeps after 5 minutes idle and wakes on the next query. Does not expire (Render's free Postgres expires after 30 days). |
| Files | Cloudflare R2 (free tier) | 10 GB. Cloudflare may ask for a payment method before enabling R2. |
| Email | Brevo (free) | 300 emails a day. |
| Video calls | LiveKit Cloud (free tier) | Monthly participant minutes. |
| Payments | Razorpay test mode | Test cards only; no real money. |

Plan limits change; check each provider's pricing page.

This is for demos and testing. Before real patients use it, move to paid plans (see [Leaving the free plan](#leaving-the-free-plan)).

**How one free service does everything.** Render's free plan has no background workers and no pre-deploy command, so [render.yaml](../render.yaml) starts the service with `node dist/start-all.js --migrate`:

1. Apply pending migrations (`prisma migrate deploy`). It tries three times, because a sleeping Neon database can refuse the first connection. If migrations fail, nothing starts and the deploy fails.
2. Start the API and the job worker as two processes.
3. If either one stops, stop the other too and exit with an error, so Render restarts the container.
4. On shutdown, pass the signal to both processes and give them 25 seconds to finish.

Measured with the free plan's limits (512 MB, 0.1 CPU): it starts in about 90 seconds and uses about 200 MB.

**What sleeping means.** While the service sleeps, the worker sleeps too:

- Emails, reminders and payment-hold expiry run when the next request wakes the service.
- Razorpay may time out on its first webhook to a sleeping service. It retries the webhook.

---

## 1. Outside accounts

Do these first; the Blueprint asks for their values.

**Neon (database)**

1. Sign up at neon.com and create a project in **AWS Asia Pacific (Singapore)**, the region closest to Render's Singapore region.
2. Open *Connect*, turn **Connection pooling off**, and copy the connection string. It looks like `postgresql://<user>:<password>@ep-xxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`. This is the direct connection; migrations need it. Keep `sslmode=require`.

**Cloudflare R2 (files)**

1. *R2 → Create bucket* `divish-files`. Keep it private.
2. *R2 → Manage API tokens → Create API token* with **Object Read & Write** on that bucket only. Note the Access Key ID, the Secret Access Key, and the S3 endpoint `https://<account-id>.r2.cloudflarestorage.com`.
3. *Bucket → Settings → CORS policy*. The web app uploads with a signed PUT and downloads with a signed GET:

   ```json
   [
     {
       "AllowedOrigins": ["https://divish-web.onrender.com"],
       "AllowedMethods": ["GET", "PUT"],
       "AllowedHeaders": ["content-type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   Use the web app's real address once Render gives it (step 4).

**Brevo (email)**

1. *Senders, domains & dedicated IPs → Domains*: add your domain and publish the DKIM and DMARC records it shows. Without a domain of your own, add and verify a single sender address. Mail from an unauthenticated domain often lands in spam.
2. *SMTP & API → API keys → Generate*: this is `BREVO_API_KEY`.

**LiveKit Cloud (calls)**

1. Create a project at cloud.livekit.io.
2. *Settings → Keys*: create a key. You get the API key, the API secret, and the project URL `wss://<project>.livekit.cloud`.

**Razorpay (payments, test mode)**

1. In test mode, *Account & Settings → API Keys → Generate*. These are `RAZORPAY_KEY_ID` (`rzp_test_…`) and `RAZORPAY_KEY_SECRET`.
2. Choose a webhook secret (`openssl rand -base64 24`, at least 16 characters). It is used in step 6.

**Two encryption keys**, generated on your computer (Git Bash):

```bash
openssl rand -hex 32   # DATA_ENCRYPTION_KEY
openssl rand -hex 32   # MFA_ENCRYPTION_KEY
```

> Keep both in a password manager. Without them, consultation notes and admins' two-step sign-in secrets cannot be read again.

## 2. Create the services from the Blueprint

1. Sign up at render.com and connect GitHub with access to `Telemedicine-System-Backend`.
2. *New → Blueprint*, pick the repository and the `main` branch. Render reads [render.yaml](../render.yaml) and shows two resources: `divish-redis` (Key Value, free) and `divish-api` (web service, free), both in Singapore.
3. Render asks for every value marked `sync: false`:

| Setting | Value |
| :--- | :--- |
| `DATABASE_URL` | Neon's direct connection string |
| `API_PUBLIC_URL` | `https://divish-api.onrender.com` (correct it in step 4 if Render assigns another name) |
| `APP_PUBLIC_URL`, `CORS_ORIGIN` | The web app's address, e.g. `https://divish-web.onrender.com` |
| `DATA_ENCRYPTION_KEY`, `MFA_ENCRYPTION_KEY` | The two hex keys |
| `BREVO_API_KEY` | From Brevo |
| `MAIL_FROM` | `Divish Telemedicine <no-reply@yourdomain.com>`, an address Brevo has verified |
| `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT` | Both `https://<account-id>.r2.cloudflarestorage.com` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | The R2 token |
| `LIVEKIT_URL` | `https://<project>.livekit.cloud` (https, not wss) |
| `LIVEKIT_PUBLIC_URL` | `wss://<project>.livekit.cloud` |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | From LiveKit Cloud |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Test keys and your webhook secret |

4. *Apply*. Render creates Key Value first, then builds the Docker image and starts the API.

The JWT secrets, the prescription signing key and the payment webhook secret are generated by Render. `REDIS_URL` comes from the Key Value instance. Key Value is created with `noeviction`, so a full queue refuses new jobs instead of silently dropping old ones.

If Render names the service differently (another account already has `divish-api`), open *divish-api → Environment*, set `API_PUBLIC_URL` to the address shown at the top of the service page, and save. Saving redeploys.

## 3. Check the deploy

In *divish-api → Logs*, in this order:

```
{"component":"launcher","msg":"Running database migrations",...}
All migrations have been successfully applied.
{"component":"launcher","msg":"Started","processes":[{"name":"api",...},{"name":"worker",...}]}
... "msg":"Job worker started"
... "msg":"Divish Telemedicine Backend running at http://0.0.0.0:3000"
```

Then, from your computer:

```bash
curl https://divish-api.onrender.com/healthz   # {"status":"UP",...}
curl https://divish-api.onrender.com/readyz    # database and redis HEALTHY
```

The service refuses to start when a setting is missing or invalid; the log line names it (`Environment validation failed: …`). Fix it under *Environment* and save.

## 4. The first administrator

The free plan has no Shell, so create the admin from your computer, against the Neon database. Use PowerShell or the VS Code terminal: they hide the password as you type. Git Bash's default window does not.

```powershell
cd d:\Health-System
git pull
npm ci
$env:DATABASE_URL = "<Neon direct connection string>"
npm run admin:create -- --email you@yourdomain.com --first-name Vishal --last-name Kushwaha
Remove-Item Env:DATABASE_URL
```

The command asks for the password twice. Admin passwords need at least 12 characters, with upper and lower case letters, a digit and a symbol. Then sign in on the web app; every admin page stays locked until two-step sign-in is set up at `/admin/security`.

Never run `npm run db:seed` against this database: it creates demo accounts whose password is published.

## 5. Webhooks

- **Razorpay** (test mode) → *Webhooks → Add New Webhook*:
  - URL: `https://divish-api.onrender.com/api/v1/payments/webhook`
  - Secret: the `RAZORPAY_WEBHOOK_SECRET` value.
  - Events: `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed`, and the `payment.dispute.*` events.
- **LiveKit Cloud** → *Settings → Webhooks*:
  - URL: `https://divish-api.onrender.com/api/v1/webhooks/livekit`
  - Signed with the same API key as `LIVEKIT_API_KEY`.

## 6. Releasing

Every merge to `main` (through `deploy → staging → main`) deploys automatically: Render builds the image, then the new container applies migrations and starts. Changes only to `docs/`, `tests/` or Markdown files do not trigger a deploy.

Neon's free plan keeps a short restore window. For your own copies, run `pg_dump` against the direct connection string now and then:

```bash
pg_dump "<Neon direct connection string>" -Fc -f divish-$(date +%F).dump
```

## Troubleshooting

| Symptom | Likely cause |
| :--- | :--- |
| Deploy fails at "database migrations" | A wrong `DATABASE_URL`, or the pooled Neon string instead of the direct one |
| `/readyz` shows redis UNHEALTHY | Key Value not created or not in Singapore; check `REDIS_URL` under *Environment* |
| The first request after a while takes about a minute | The free service was asleep |
| Emails never arrive | *Logs*: Brevo 401/403 means the key; 400 means Brevo refused the message, usually an unverified sender |
| Uploads fail in the browser | The R2 CORS rule does not list the web app's address, or lacks `PUT` or the `content-type` header |
| Payments stay pending | The Razorpay webhook URL or secret is wrong (Razorpay shows each delivery attempt), or the service was asleep and Razorpay has not retried yet |
| The service restarts repeatedly | *Logs*: a launcher line names the process that stopped (`api stopped on its own`); the lines before it say why |

## Leaving the free plan

When real users arrive:

1. **Move to paid instances.** Set `divish-api` to a paid instance type (no sleeping). Add a Background Worker (`dockerCommand: node dist/worker.js`). Give the API `preDeployCommand: ./node_modules/.bin/prisma migrate deploy` and `dockerCommand: node dist/server.js`.
2. **Make the queue durable.** Move Key Value to a paid plan, which keeps its data on disk.
3. **Size the database.** Move Neon to a paid plan, or another managed Postgres, once storage or compute limits are near.
4. **Switch Razorpay to live keys,** with a live webhook and its own secret.
