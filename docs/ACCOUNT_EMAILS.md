# Account setup and password recovery

Creating a company sends its administrator a **Set your password** invitation.
The recipient opens the link, enters a new password and confirms it, then signs
in. The invitation expires after 24 hours. Forgot password sends a reset link
that expires after 15 minutes; it also replaces an expired invitation.

Both emails use the STM Mexa IoT sender name, HTML and plain-text versions,
and the same branded layout. Company creation reports SMTP acceptance as
`welcome_email: sent`, `failed` or `unknown` (after a 20-second wait).
Acceptance by SMTP does not guarantee inbox delivery.

Only SHA-256 token hashes are saved in the existing `password_reset_tokens`
table. Tokens are issued inside a transaction; company creation rolls back if
its invitation cannot be saved. Issuing another link invalidates previous
links. Successful redemption consumes all outstanding links, updates the
password and authorization revision, and revokes existing sessions in one
transaction. Per-account transaction locks serialize issue/redeem requests.
Opening a link does not consume it; submitting the new password does.
No database migration is required.

## Configuration

Set `PUBLIC_FRONTEND_URL=https://stmmexa.stmcnc.com` (or the installation's
canonical HTTPS application URL). This must be one URL, not the browser CORS
allowlist. `FRONTEND_URL` remains supported; legacy comma-separated values
select a valid public HTTPS site, preferring the STM Mexa production site.
Localhost HTTP is accepted only outside production. Invalid explicit public
URLs fail before company creation. Browser allowlists belong in `CORS_ORIGINS`.

Welcome emails, password resets, emailed reports and alarm emails share the
same SMTP settings. For STM MEXA, the sender is **STM Mexa IoT
<noreply@stmmexa.com>**. Keep the app password in the API server's secret
environment.

```dotenv
EMAIL_SMTP_HOST=smtppro.zoho.in
EMAIL_SMTP_PORT=465
EMAIL_USER=noreply@stmmexa.com
EMAIL_PASS=<Zoho app password>
```

The example uses Zoho India for a paid organization. Use the host shown under
the mailbox's [Zoho SMTP server settings](https://www.zoho.com/mail/help/zoho-smtp.html).
Port 465 uses implicit TLS and port 587 requires STARTTLS. If the sender is an
authorized Zoho alias, set `EMAIL_FROM=noreply@stmmexa.com` and authenticate
with the alias's mailbox in `EMAIL_USER`.

Changing mail providers uses the same API mailer and templates. Set
`EMAIL_SMTP_HOST=smtp.gmail.com`, the Gmail account as `EMAIL_USER`, and its
app password as `EMAIL_PASS` for Gmail. Leave `EMAIL_FROM` unset to send from
the authenticated mailbox. For other providers, use their authenticated SMTP
host and port with the same settings. The API uses one SMTP account at a time.

Run `node scripts/email-check.js` with the new settings before restarting
`iot-app` with `pm2 restart iot-app --update-env`. Verification signs in
without sending mail. The optional `--to` flag sends one test email to the
specified address. Verify the received From address before closing the change.

## Verification

Backend tests mock the database and mail transport. Browser tests in
`FrontendIOT/e2e/password-setup.spec.ts` stub every API call and cover matching
passwords, setup/reset wording, duplicate submissions, expired-link recovery,
forgot password and phone layout. No customer account or password is changed
by these tests.
