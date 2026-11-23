# AppSail deploy and environment variables

## Why dashboard values disappear

`catalyst deploy` uploads **`app-config.json`** → `env_variables` to AppSail. That **replaces** what you set in the Catalyst console. If `app-config.json` has `PAYSTACK_SECRET_KEY: ""`, Paystack stops working after every deploy.

## Recommended workflow

1. Keep real secrets only in **`backend/.env`** (gitignored), not in `app-config.json`.
2. From `backend/`, deploy with:
   ```bash
   npm run deploy
   ```
   - **predeploy** (in `app-config.json`): copies secrets from `.env` into `app-config.json`
   - **catalyst deploy**: ships code + full env to AppSail
   - **deploy:strip**: removes secrets from `app-config.json` again so you do not commit them

3. Or run `catalyst deploy` alone — **predeploy still runs** and injects from `.env` before upload.

You do **not** need to re-enter Paystack/SMTP/JWT in the AppSail console on every deploy if `.env` has them.

## Optional: console-only secrets

If you prefer secrets **only** in the Catalyst UI:

- Remove secret keys from `app-config.json` entirely (already done for JWT, Paystack, SMTP password).
- Remove or disable `scripts.predeploy` in `app-config.json` so deploy does not push empty overrides.

Note: any key still present in `app-config.json` on deploy will overwrite the console value for that key.

## Live URLs vs local `.env`

`PORTAL_BASE_URL` and `API_PUBLIC_URL` in `app-config.json` point at **Slate / AppSail**. Local `.env` may still use `localhost` — that is fine for `npm run dev:node`. Deploy uses the URLs in `app-config.json` for those keys unless you also set them in `.env` (inject script only updates the keys listed in `scripts/inject-app-config-env.js`).

## Paystack recurring (subscriptions)

Recurring billing uses **Paystack Plans + Subscriptions**, not an in-app cron.

1. **Data Store columns** (see `datastore-schema.md`): add `paystack_plan_code` on `plans`; on `subscriptions` add `paystack_authorization_code`, `paystack_subscription_code`, and `paystack_email_token` (remove legacy `payfast_token` after copying values if any).
2. **Plans**: creating or updating a plan syncs a Paystack plan (`PLN_…`).
3. **Subscriptions**: creating a subscription syncs the plan, creates a local invoice, then the client’s first **Pay with Paystack** uses `plan` on initialize → Paystack owns renewals.
4. **Webhook URL** (Paystack Dashboard → Developers → Webhooks):  
   `https://<your-appsail-api>/api/paystack/webhook`  
   Enable events: `charge.success`, `charge.failed`, `subscription.create`, `subscription.disable`, `subscription.not_renew`, `invoice.create`, `invoice.payment_failed`, `invoice.update`.
5. After deploy, open **Settings** (or run a test subscription) once so existing plans without `paystack_plan_code` get synced via edit → save in Plans.

## SMTP on live (AppSail)

The portal sends mail with **nodemailer** over **SMTP** (`SMTP_HOST`, `SMTP_PORT`, etc.) from the **AppSail runtime** — the same env vars as local (`backend/.env` → `npm run deploy` / inject script).

### Why local works but live times out

| Environment | What happens |
|---------------|----------------|
| **Your Mac** | Can open `mail.emarketingconcepts.co.za:587` → email sends. |
| **AppSail (Zoho cloud)** | TCP to that host **hangs or never connects** → `Connection timeout` (often before 10s; AppSail request limit ~30s). |

That is almost always **network/firewall on the mail server** (only home/office IPs allowed, or blocks unknown datacenters). It is **not** fixed by Catalyst “Mail → SMTP” in the console if that relay also cannot reach your host — both paths hit the same remote SMTP server.

### What to do (pick one)

1. **Allow cloud SMTP (keep current mailbox)**  
   Ask whoever runs `mail.emarketingconcepts.co.za` to allow **inbound SMTP on port 587** (and/or **465**) from **Zoho Catalyst / AppSail** egress IPs. Zoho support can provide IP ranges if the host needs an allowlist.  
   Then set on live (via `.env` + redeploy):
   - `SMTP_HOST=mail.emarketingconcepts.co.za`
   - `SMTP_PORT=587`, `SMTP_SECURE=false` (STARTTLS on 587)  
   - Or try `SMTP_PORT=465`, `SMTP_SECURE=true` if 587 is blocked but 465 is open.
   - `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM_EMAIL` matching the mailbox.

2. **Use an SMTP relay built for cloud apps (recommended if allowlist is hard)**  
   SendGrid, Amazon SES, Mailgun, Resend (SMTP or HTTPS API), Microsoft 365, or Zoho Mail — host/user/pass from that provider. AppSail can usually reach these. Put those values in **live `.env`** and redeploy.

3. **Verify after deploy**  
   - Staff → **Settings → Integrations**: Email (SMTP) should show your host.  
   - On your machine: `cd backend && npm run test:smtp you@example.com` (tests **local** `.env` only).  
   - On live: trigger **Forgot password** or **Email invoice** and check `notification_logs` in Data Store (`FAILED` + error message).

Optional: `SMTP_TIMEOUT_MS=15000` in env (default 10000) — does not fix a blocked host; only fails a bit faster.

### Env keys (live)

Same as `backend/.env.example`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM_EMAIL`, `SMTP_FROM_NAME`, `SMTP_SECURE`, optional `SMTP_TIMEOUT_MS`.

Do **not** rely on empty strings in `app-config.json` — use `npm run deploy` so `scripts/inject-app-config-env.js` copies from `.env`.
