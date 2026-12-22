# Parking Lot

Features we decided not to build during the backend remediation (phases 0 to 13). Nothing here is broken: each item lists what the system does today and what building it would take. Pick one up as a new phase when it becomes a priority.

| # | Feature | Area | Today | Blocks production? |
|---|---|---|---|---|
| 1 | Real SMS gateway | Notifications | SMS go to a development outbox in Redis | **Yes, for SMS** |
| 2 | Call recordings | Consultations | Calls are not recorded | No |
| 3 | Chat read receipts | Consultations | Messages have no "read" state | No |
| 4 | Admin view of consultation chats | Admin | Admins can't open a chat | No |
| 5 | GST split (CGST, SGST, IGST) | Payments | Invoices show one GST line | Depends on tax advice |
| 6 | Retention for payment webhook records | Payments | Kept forever | No (slow growth) |
| 7 | IP allow-list for payment webhooks | Payments | Signature check and rate limit only | No |
| 8 | Automatic payouts to doctors | Payments | An admin transfers and records each payout | No |

## 1. Real SMS gateway

**Today:** `SMS_PROVIDER` accepts only `dev`. That adapter writes each message to a Redis outbox (`sms:outbox`) that developers and tests read. Numbers are normalised to E.164 and each number is limited to `SMS_RATE_LIMIT_PER_HOUR`. In production, a patient who turns on text reminders gets the in-app notice and email, but no text message.

**To build:** an adapter for MSG91 or Twilio behind the existing `SmsSender` interface (`src/infrastructure/sms/sms-sender.ts`), its settings with validation, DLT template registration for India, and delivery status webhooks. Until then, keep `reminderSms` hidden in the UI.

## 2. Call recordings

**Today:** LiveKit carries the audio and video, and nothing is stored.

**To build:** LiveKit Egress to object storage, explicit consent from both parties before recording starts, encryption at rest, access limited to the two participants (and admins with an audited reason), and a retention period agreed with legal. Recordings are health records, so they fall under the same PHI rules as prescriptions.

## 3. Chat read receipts

**Today:** chat history and live delivery work; messages have no "read" state.

**To build:** a per-participant "last read message" cursor, a WebSocket event when it moves, and an unread count per consultation.

## 4. Admin view of consultation chats

**Today:** only the two participants can read a consultation's chat. Admins can't open one, even to handle a complaint.

**To build:** a read-only admin endpoint that requires MFA and a written reason, writes an audit entry for every read, and possibly needs the patient's consent. Decide the policy before building it.

## 5. GST split (CGST, SGST, IGST)

**Today:** invoices are numbered without gaps per financial year and show one GST line at `INVOICE_GST_PERCENT` (default 0). Seller, GSTIN and SAC code are settings.

**To build:** the patient's state (place of supply), CGST plus SGST for the same state and IGST otherwise, and the split on the invoice PDF. Confirm with a tax adviser whether online consultations are taxable for this business at all.

## 6. Retention for payment webhook records

**Today:** every payment webhook is recorded in `payment_webhook_events` so a repeated event is recognised and ignored. The table is never cleaned.

**To build:** a sweep that deletes rows older than a set period (for example 180 days), with the period chosen to be longer than any provider's retry window.

## 7. IP allow-list for payment webhooks

**Today:** the webhook is protected by the provider's HMAC signature over the raw body and by the global per-IP rate limit.

**To build:** an optional list of the provider's published IP ranges, checked before the signature. This is defence in depth, not a fix: the signature already stops forged events.

## 8. Automatic payouts to doctors

**Today:** the doctor ledger is exact (earnings, refunds and lost disputes). An admin sees what each doctor is owed (`GET /admin/payouts/balances`), transfers it from the bank, and records it (`POST /admin/payouts`). A payout must equal the balance at that moment.

**To build:** RazorpayX (or a bank API) transfers, doctors' verified bank accounts, payout status webhooks, a schedule (for example weekly), and TDS where it applies.
