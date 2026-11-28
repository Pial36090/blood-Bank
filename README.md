# Vitalis Blood Bank

## Run locally

Requires Node.js 22.13 or newer.

```powershell
$env:ADMIN_EMAIL = "admin@example.com"
$env:ADMIN_PASSWORD = "use-a-unique-password-at-least-12-characters"
npm.cmd start
```

Open `http://127.0.0.1:3000`. Donors can register with an email address or phone number; administrators sign in at `/admin`. The SQLite database is created at `data/vitalis.sqlite`.

The initial donor directory contains example profiles with `.test` email addresses, not real donors. Replace those profiles with verified, consented donor information before making the site available to the public. Donor contact details are intentionally visible to visitors.

For deployment, terminate HTTPS at a trusted proxy, set `NODE_ENV=production` so session cookies are marked `Secure`, set `APP_ORIGIN` to the exact public origin (for example, `https://blood.example.com`), restrict network access appropriately, and protect/backup the database. Configure the admin credentials through environment variables; no default admin account is created.
