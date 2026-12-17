#!/usr/bin/env node
/*
 * Can this server send email — password resets, a new company admin's
 * password setup invitation, emailed reports, alarm emails?
 *
 *   cd <the API folder> && node scripts/email-check.js
 *   cd <the API folder> && node scripts/email-check.js --to you@example.com   (also sends one test email)
 *
 * Reads the API's .env and checks the configured SMTP login. It touches no database.
 */
const path = require('path');
const { smtpSettings } = require('../src/utils/nodemailer/settings');

function safeReason(err, pass) {
  return String(err?.message || err).replaceAll(pass, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** The flags this script takes. */
function optionsOf(args) {
  const i = args.indexOf('--to');
  return { to: i >= 0 ? args[i + 1] || null : null };
}

async function main({ env = process.env, mailer = () => require('../src/utils/nodemailer'), to = null } = {}) {
  let settings;
  try {
    settings = smtpSettings(env);
  } catch (err) {
    console.log(`FAILED: ${err.message}`);
    return 1;
  }
  const { host, port, user, pass, from } = settings;
  console.log(`SMTP server: ${host}, port ${port}`);
  console.log(`SMTP account: ${user}`);
  console.log(`From address: ${from}`);

  try {
    await mailer().verify();
  } catch (err) {
    const reason = safeReason(err, pass);
    console.log(`FAILED: ${reason}`);
    const failure = `${err?.code || ''} ${reason}`;
    if (/\b53[45]\b|EAUTH/i.test(failure)) {
      console.log('SMTP authentication was rejected. Check the mailbox username and its SMTP app password.');
    } else if (/ETIMEDOUT|ECONNREFUSED|ECONNRESET|ESOCKET|ENOTFOUND|ECONNECTION|timed? ?out/i.test(failure)) {
      console.log(`The mail server could not be reached (${host}, port ${port}). Check outbound TCP and the SMTP server settings.`);
    }
    return 1;
  }
  console.log('OK: the mail server accepted the sign-in.');

  if (to) {
    try {
      await mailer().sendEmail({ to, subject: 'STM MEXA — test email',
        text: 'This server can send email: password resets, welcome emails and reports will arrive.' });
      console.log(`OK: a test email was sent to ${to}.`);
    } catch (err) {
      console.log(`FAILED to send to ${to}: ${safeReason(err, pass)}`);
      return 1;
    }
  }
  return 0;
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  main(optionsOf(process.argv.slice(2))).then(code => process.exit(code), err => { console.log(`FAILED: ${err.message}`); process.exit(1); });
}

module.exports = { main, optionsOf };
