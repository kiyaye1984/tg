# Edil Raffle — Plain-Language Go-Live, Backup & Monitoring Guide

Prepared for Yoseph · Keep `LIVE_MODE="false"` until every step below is complete.

---

## 1. Legal & Policy Gates (Do First)
1. **Ethiopian Lottery Service Permit**: Obtain an official raffle permit number. Every live round requires this permit number, and players see it on the round screen.
2. **Online Sales Confirmation**: Confirm in writing with your legal advisor / the Ethiopian Lottery Service that your permit allows online ticket sales through Telegram.
3. **Telegram Terms**: Review Telegram's current Terms of Service and Mini App rules to confirm your raffle operates cleanly under Telegram's rules.
4. **Winnings Tax Configuration**: Confirm winnings withholding rules with an Ethiopian tax advisor, then set the rate in **Admin → Tax Config & Audit Log** (or `DEFAULT_TAX_RATE_PERCENT`).

---

## 2. Generate Your Secrets
Never reuse passwords or paste secret tokens into code or chat. Use `.env.example` as your reference list and store the real values in your hosting **Secrets** settings:

Run this command three separate times on your computer (or Cloud Shell) to create three unique random keys:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Assign one output to each of:
- `ENCRYPTION_KEY` (encrypts bank account numbers, draw seeds, and pickup codes — **back this key up safely in a password manager; if lost, encrypted values cannot be read**)
- `TELEGRAM_WEBHOOK_SECRET` (verifies incoming Telegram Bot updates)
- `CRON_SECRET` (protects the per-minute scheduled job endpoints)

Also collect from Telegram:
- `TELEGRAM_BOT_TOKEN`: From `@BotFather` when creating your bot.
- `ADMIN_TELEGRAM_ID`: Your numeric Telegram ID from `@userinfobot` (digits only, e.g. `123456789`, never your `@username`).
- `TELEGRAM_CHANNEL_ID`: Optional channel ID (e.g. `-1001234567890`) or `@channel_handle` where your bot is an administrator for public round and winner announcements.

---

## 3. Commercial Hosting & Production Deployment
**Important**: Do not rely on Vercel Hobby. This app must run on commercial hosting that supports long-lived PostgreSQL connections and 1-minute scheduled jobs (Google Cloud Run + Cloud SQL PostgreSQL in `europe-west2`, as configured here).

1. Apply database schema if deploying to a fresh PostgreSQL instance:
   ```bash
   npx drizzle-kit push --config=src/db/drizzle.config.ts
   ```
2. Build the frontend bundle and start the production Node server on port `3000`:
   ```bash
   npm run build
   npm start
   ```
3. Confirm `APP_URL` matches your public `https://` service URL (no trailing slash).
4. Set `LIVE_MODE="true"` only after completing Section 1 through Section 6 and verifying everything in **Admin → Go-Live Checklist**.

---

## 4. Register Telegram Bot Webhook & Mini App Button
Once `APP_URL`, `TELEGRAM_BOT_TOKEN`, and `TELEGRAM_WEBHOOK_SECRET` are set on your live environment, run once:
```bash
npm run bot:set-webhook
```
This tells Telegram:
- Where to deliver bot commands and admin Approve/Reject button clicks (`https://<APP_URL>/api/telegram/webhook`) with your secret header.
- What URL to open when users tap your bot's **Open Edil Raffle** menu button.

---

## 5. Per-Minute Scheduled Jobs (Cloud Scheduler)
Expired 5-minute ticket reservations, round sales deadlines, provably fair `drand` draws, and Telegram Outbox retries all run via a single idempotent endpoint:
- **URL**: `POST https://<APP_URL>/api/cron/tick`
- **Schedule**: Every 1 minute (`* * * * *`)
- **HTTP Header**: `Authorization: Bearer <CRON_SECRET>`

In Google Cloud Console → **Cloud Scheduler**, create a job in `europe-west2` with those exact settings. You can also test it manually from **Admin → Run Scheduled Tick**.

---

## 6. Automated Database Backups & Restore Drill
Your database (`Cloud SQL PostgreSQL` instance in `europe-west2`) holds all tickets, reservations, `UsedTransaction` anti-replay records, encrypted bank details, and audit logs.

### Enable Automated Backups
In Google Cloud Console → **SQL → Backups**:
1. Enable **Automated daily backups** (retain at least 30 days).
2. Enable **Point-in-time recovery (PITR)** so you can recover to any exact minute.

### Monthly Restore Verification Drill
A backup is only reliable if you have tested restoring it:
1. Clone your production Cloud SQL instance to a temporary staging instance (or export via `pg_dump` and restore into a scratch database).
2. Run read-only checks on the restored copy:
   ```sql
   SELECT count(*) FROM rounds;
   SELECT count(*) FROM used_transactions;
   SELECT count(*) FROM winners;
   ```
3. Delete the temporary staging instance after confirming row counts match.

---

## 7. Monitoring & Alerts
1. **Health & Database Readiness Probe**:
   - Point Google Cloud Monitoring (Uptime Check) or an external monitor at:
     `GET https://<APP_URL>/api/health/ready`
   - It checks PostgreSQL with `SELECT 1` and returns `HTTP 200` (`{ "ok": true, "dbOk": true }`) when healthy, or `HTTP 503` if the database is unreachable.
   - Set an email/SMS alert if two consecutive checks fail.
2. **Error & Outbox Alerts**:
   - Alert on any `HTTP 5xx` responses in Cloud Run logs.
   - Check **Admin → Go-Live Checklist** (`Outbox Queue` counter) or query `SELECT count(*) FROM outbox WHERE sent_at IS NULL AND attempts >= 3;` — if greater than `0`, check your bot token or channel permissions.
3. **Audit Log Review**:
   - Inspect **Admin → Tax & Audit Log** after every manual payment approval, refund payout, or winner fulfillment.

---

## 8. Independent Draw Verification
After any round finishes (`DRAWN`), players can verify fairness in two ways:
- **Inside the Mini App**: Open the **Verify** tab and tap **Reproduce Winners in Browser**.
- **Command Line**: Export the round's verification JSON from `GET /api/tg/rounds/<ROUND_ID>/verify-draw` and run:
  ```bash
  npm run verify:draw -- --file round-proof.json
  ```
