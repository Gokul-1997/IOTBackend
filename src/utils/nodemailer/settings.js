function smtpSettings(env = process.env) {
  const user = env.EMAIL_USER?.trim();
  const pass = env.EMAIL_PASS;
  if (!user || !pass) {
    throw new Error('EMAIL_USER and EMAIL_PASS must both be set.');
  }

  const configuredHost = env.EMAIL_SMTP_HOST?.trim();
  const from = env.EMAIL_FROM?.trim() || user;
  // Existing Gmail installations can keep sending until their new SMTP login is verified.
  const legacyGmail = !configuredHost && from === user && /@(gmail|googlemail)\.com$/i.test(user);
  const host = configuredHost || (legacyGmail ? 'smtp.gmail.com' : '');
  if (!host) {
    throw new Error('Set EMAIL_SMTP_HOST to the outgoing server for EMAIL_USER.');
  }

  const port = Number(env.EMAIL_SMTP_PORT?.trim() || 465);
  if (port !== 465 && port !== 587) {
    throw new Error('EMAIL_SMTP_PORT must be 465 (implicit TLS) or 587 (STARTTLS).');
  }

  return { host, port, user, pass, from };
}

module.exports = { smtpSettings };
