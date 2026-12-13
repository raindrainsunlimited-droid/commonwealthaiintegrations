# Commonwealth AI Integrations website

Single-page static site. No build step.

- `index.html` — the whole site
- `favicon.png`, `apple-touch-icon.png`, `logo-512.png` — icons and `logo.webp` (the Commonwealth seal used on the page)
- `vercel.json` — Vercel settings

## Deploy
Import this repo in Vercel (Add New → Project). Framework preset: **Other**. No build command, output directory is the repo root.

## Contact form
The quote form sends through Formspree. Create a form at formspree.io, copy its endpoint
(looks like `https://formspree.io/f/xxxxxxxx`) and paste it into `FORM_ENDPOINT` near the bottom of `index.html`.

## CRM (`/crm`)
Private sales CRM for the team: a leads board (drag and drop), closes with packages and amount, invoices with Whop pay links, and logins with roles.

- Page: `crm/index.html`. API: `api/crm.js` (one Vercel function), helpers in `api/_lib/`.
- Database: Neon Postgres, connected in Vercel → Storage (adds `DATABASE_URL`). Tables are created on first use.
- Environment variables (Vercel → Settings → Environment Variables):
  - `DATABASE_URL`: added by the Neon connection.
  - `CRM_SESSION_SECRET`: long random string that signs sign-in cookies.
  - `CRM_OWNER_PASSWORD`: the shared owner password. Owners pick "Owner sign-in" and enter their name and this password; once an owner changes it in Team, the CRM uses the new one. Sales reps create their own account and an owner approves it in Team.
  - Email sending: an owner connects a Private Email mailbox in the CRM's Settings (no env var; the password is stored encrypted, so changing `CRM_SESSION_SECRET` means reconnecting). Or `RESEND_API_KEY` and `CRM_FROM_EMAIL` (e.g. `Commonwealth AI Integrations <invoices@cwintegrations.ai>`, domain verified in Resend), `CRM_REPLY_TO`. Without them, invoices are copied and sent from your own email.
- Payments: recorded per deal (`crm_payments`), with or without an invoice. An invoice turns paid when its payments cover it. Monthly plan payments don't reduce the one-time balance.
- Roles: owner (shared owner sign-in), admin (everything), sales rep (all leads and their own sales; no invoices, settings or other people's deal amounts). New people sign up at `/crm` and the owner or an admin approves them under Team.
