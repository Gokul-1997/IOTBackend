const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../db');
const crypto = require('crypto');
const { revisionOf, invalidateUsers } = require('../lib/auth-revision');
const { sendEmail } = require('../utils/nodemailer');
const { generateResetPasswordEmail } = require('../utils/nodemailer/emailTemplates/generateResetPasswordTemplate');

const { createPasswordLink, savePasswordLink, lockPasswordLinks } = require('../lib/password-links');
const { assertPasswordPolicy } = require('../lib/password-policy');

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_TIME_MINUTES = 15;

/* Signed-in devices per user. It was 2, so a third sign-in (the office PC,
   the phone, the shop-floor screen) signed the oldest one out at its next
   refresh. */
const MAX_SESSIONS = Math.max(1, Number(process.env.MAX_SESSIONS_PER_USER) || 5);

/* Compared against when the email is unknown, so "no such user" takes as
   long as a wrong password and the two cannot be told apart by timing. */
const DUMMY_HASH = '$2b$10$g7SbVd3IAdTf4QurRFh2M.TXMs6HPf9/WsdpcA4IdEfAZ9Gye44Yi';   // bcrypt, cost 10, of a random string
const INVALID_LOGIN = { status: 401, message: 'Invalid credentials' };

// Access token short; refresh token long
const ACCESS_EXPIRES = '15m';
const REFRESH_TTL_DAYS = 7;

function signAccessToken(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: ACCESS_EXPIRES });
}

// Hash a raw token with SHA-256 before storing in DB
function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// Generate a random refresh token (raw value returned to client)
function generateRefreshToken() {
  return crypto.randomBytes(48).toString('hex');
}

/* S&T disabling a company shuts out everyone in it: its admin, its users,
   every role it made. Their accounts are left as they are, so turning the
   company back on restores exactly who could sign in before. */
const COMPANY_DISABLED = {
  status: 403,
  code: 'COMPANY_DISABLED',
  message: "Your company's access has been turned off. Contact S&T to turn it back on."
};

exports.login = async ({ email, password }, req) => {
  if (!email || !password) throw { status: 400, message: 'Email and password required' };

  // Step 1: Get user WITHOUT lock first (read-only)
  const userRes = await db.query(
    `SELECT u.id, u.email, u.username, u.password_hash, u.plant_id, u.company_id, u.user_type,
            u.is_active, u.auth_revision, u.failed_login_attempts, u.lock_until,
            c.company_name, c.logo_url AS company_logo_url, COALESCE(c.is_active, true) AS company_active
     FROM users u
     LEFT JOIN companies c ON c.id = u.company_id
     WHERE u.email = $1`,
    [email]
  );

  /* An unknown email gets the same answer, after the same bcrypt work, as a
     wrong password: "User not found" (404) told anyone which addresses have
     accounts. */
  if (!userRes.rowCount) {
    await bcrypt.compare(password, DUMMY_HASH);
    throw INVALID_LOGIN;
  }

  const user = userRes.rows[0];

  if (user.lock_until && new Date(user.lock_until) > new Date()) {
    throw { status: 403, message: 'Account locked. Try again later.' };
  }

  // Step 2: Validate password (CPU-bound, no DB lock needed)
  const passwordValid = await bcrypt.compare(password, user.password_hash);

  if (!passwordValid) {
    /* Counted in the database, not read-then-written here: two wrong
       passwords at the same moment used to both write "1". */
    db.query(
      `UPDATE users
          SET failed_login_attempts = COALESCE(failed_login_attempts, 0) + 1,
              lock_until = CASE WHEN COALESCE(failed_login_attempts, 0) + 1 >= $2
                                THEN now() + make_interval(mins => $3) ELSE lock_until END
        WHERE id = $1`,
      [user.id, MAX_FAILED_ATTEMPTS, LOCK_TIME_MINUTES]
    ).catch(err => console.error('Failed to update login attempts:', err));

    throw INVALID_LOGIN;
  }

  // only after the password: otherwise "Account inactive" says the address has an account
  if (!user.is_active) throw { status: 403, message: 'Account inactive' };

  // after the password, so only the account's owner learns the company is off
  if (user.company_active === false) throw COMPANY_DISABLED;

  // Step 3: Get roles + permissions + company plan in parallel
  const [roleRes, permRes, planRes, companyPermRes] = await Promise.all([
    db.query(
      `SELECT r.role_name
       FROM roles r
       JOIN user_roles ur ON ur.role_id = r.id
       WHERE ur.user_id = $1`,
      [user.id]
    ),
    db.query(
      `SELECT DISTINCT p.permission_key
       FROM permissions p
       JOIN role_permissions rp ON rp.permission_id = p.id
       JOIN user_roles ur ON ur.role_id = rp.role_id
       WHERE ur.user_id = $1`,
      [user.id]
    ),
    user.company_id
      ? db.query(
          `SELECT p.plan_code, p.plan_name, p.tier,
                  COALESCE(cp.max_users, p.max_users)       AS max_users,
                  COALESCE(cp.max_plants, p.max_plants)     AS max_plants,
                  COALESCE(cp.max_machines, p.max_machines) AS max_machines
           FROM company_plans cp
           JOIN plans p ON p.id = cp.plan_id
           WHERE cp.company_id = $1 AND cp.is_active = true`,
          [user.company_id]
        )
      : Promise.resolve({ rows: [] }),
    // Company-level allowed permissions (what super user granted)
    user.company_id
      ? db.query(
          `SELECT p.permission_key
           FROM company_permissions cp
           JOIN permissions p ON p.id = cp.permission_id
           WHERE cp.company_id = $1`,
          [user.company_id]
        )
      : Promise.resolve({ rows: [] })
  ]);

  const roles = roleRes.rows.map(r => r.role_name);
  const permissions = permRes.rows.map(p => p.permission_key);
  const plan = planRes.rows[0] || null;
  const company_permissions = companyPermRes.rows.map(r => r.permission_key);
  const is_snt_super = roles.includes('SNT_SUPER');

  await require('../licensing/runtime').assertAccess({ company_id: user.company_id, is_snt_super });

  // Step 4: Only update session info (use transaction)
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Update login info
    await client.query(
      `UPDATE users
       SET failed_login_attempts = 0,
           lock_until = NULL,
           last_login_at = now(),
           last_login_ip = $1
       WHERE id = $2`,
      [req.ip, user.id]
    );

    // Create refresh session — store hashed token, return raw to client
    const refreshToken = generateRefreshToken();
    const hashedRefreshToken = hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);

    await client.query(
      `INSERT INTO user_sessions (user_id, refresh_token, expires_at, last_ip, user_agent)
       VALUES ($1, $2, $3, $4, $5)`,
      [user.id, hashedRefreshToken, expiresAt, req.ip, req.headers['user-agent'] || null]
    );

    // Keep only the newest MAX_SESSIONS sessions
    await client.query(
      `UPDATE user_sessions
       SET revoked = true
       WHERE user_id = $1
         AND revoked = false
         AND id NOT IN (
           SELECT id FROM user_sessions
           WHERE user_id = $1 AND revoked = false
           ORDER BY created_at DESC
           LIMIT $2
         )`,
      [user.id, MAX_SESSIONS]
    );

    await client.query('COMMIT');

    // Step 5: Generate tokens and return
    const tokenPayload = {
      user_id:    user.id,
      plant_id:   user.plant_id,
      company_id: user.company_id,
      user_type:  user.user_type,
      auth_revision: revisionOf(user.auth_revision),
      is_snt_super,
      roles,
      permissions,
      plan: plan ? { plan_code: plan.plan_code, tier: plan.tier } : null
    };

    const accessToken = signAccessToken(tokenPayload);

    return {
      accessToken,
      refreshToken,
      user: {
        id:           user.id,
        email:        user.email,
        username:     user.username,
        company_name: user.company_name || null,
        // the company's picture, in every page's header (3 Dec 2026)
        company_logo_url: user.company_logo_url || null,
        plant_id:     user.plant_id,
        company_id:   user.company_id,
        user_type:    user.user_type,
        is_snt_super,
        roles,
        permissions,
        company_permissions,
        plan
      }
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
};

exports.refresh = async (refreshToken, req) => {
  if (!refreshToken) throw { status: 401, message: 'Refresh token required' };

  // Hash the incoming raw token before looking up in DB
  const hashedToken = hashToken(refreshToken);

  const sessionRes = await db.query(
    `SELECT s.user_id, s.expires_at, s.revoked,
            u.email, u.username, u.plant_id, u.is_active, u.auth_revision,
            COALESCE(c.is_active, true) AS company_active
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN companies c ON c.id = u.company_id
     WHERE s.refresh_token = $1`,
    [hashedToken]
  );

  if (!sessionRes.rowCount) throw { status: 401, message: 'Invalid refresh token' };

  const s = sessionRes.rows[0];
  if (s.revoked) throw { status: 401, message: 'Session revoked' };
  if (new Date(s.expires_at) <= new Date()) throw { status: 401, message: 'Session expired' };
  if (!s.is_active) throw { status: 403, message: 'Account inactive' };
  // the session is kept, so it works again if S&T turns the company back on
  if (s.company_active === false) throw COMPANY_DISABLED;

  // reload roles/permissions (or cache)
  const roleRes = await db.query(
    `SELECT r.role_name
     FROM roles r
     JOIN user_roles ur ON ur.role_id = r.id
     WHERE ur.user_id = $1`,
    [s.user_id]
  );
  const roles = roleRes.rows.map(r => r.role_name);

  const permRes = await db.query(
    `SELECT DISTINCT p.permission_key
     FROM permissions p
     JOIN role_permissions rp ON rp.permission_id = p.id
     JOIN user_roles ur ON ur.role_id = rp.role_id
     WHERE ur.user_id = $1`,
    [s.user_id]
  );
  const permissions = permRes.rows.map(p => p.permission_key);

  // reload company + plan on refresh
  const sessionUser = await db.query(
    `SELECT u.company_id, u.user_type, c.logo_url AS company_logo_url
       FROM users u LEFT JOIN companies c ON c.id = u.company_id WHERE u.id = $1`, [s.user_id]
  );
  const su = sessionUser.rows[0] || {};
  const is_snt_super_refresh = roles.includes('SNT_SUPER');

  await require('../licensing/runtime').assertAccess({ company_id: su.company_id, is_snt_super: is_snt_super_refresh });

  /* What the company has been granted, read fresh. Login sends this to the
     browser once and nothing ever updated it, so a change made in Manage
     Access reached a signed-in user only when they signed out and back in —
     however long that took. Refresh runs every ~14 minutes for anyone with
     the app open, which makes it the natural place to carry it. */
  const companyPermRes = su.company_id
    ? await db.query(
        `SELECT p.permission_key
           FROM company_permissions cp
           JOIN permissions p ON p.id = cp.permission_id
          WHERE cp.company_id = $1`,
        [su.company_id]
      )
    : { rows: [] };
  const company_permissions = companyPermRes.rows.map(r => r.permission_key);

  const accessToken = signAccessToken({
    user_id:    s.user_id,
    plant_id:   s.plant_id,
    company_id: su.company_id,
    user_type:  su.user_type,
    // This snapshot precedes the role/permission reads. If a concurrent
    // mutation commits while refreshing, its revision rejects this token;
    // never pair a newer revision with grants read before that mutation.
    auth_revision: revisionOf(s.auth_revision),
    is_snt_super: is_snt_super_refresh,
    roles,
    permissions
  });

  // the company's picture comes along, so a new one reaches everyone signed in within a refresh
  return { accessToken, roles, permissions, company_permissions,
    company_id: su.company_id, plant_id: s.plant_id, user_type: su.user_type,
    company_logo_url: su.company_logo_url ?? null,
    is_snt_super: is_snt_super_refresh, auth_revision: revisionOf(s.auth_revision) };
};

/* =========================================================
   RESET PASSWORD

   Forgot password says plainly what happened (17 Dec 2026, the user's call):
   no account with that email, an account that is turned off, the email sent,
   or the email not sent. It used to answer "If the account exists, a reset
   link has been sent" to everything — even an address with no account, and
   even when the mail server refused the message — so nobody could tell what
   to do next. Telling who has an account is held back by the rate limits on
   this route: per address and per email (middleware/rateLimit).
   ========================================================= */
/** How long the page waits for the mail server before saying the email is on its way. */
const RESET_MAIL_WAIT_MS = 15_000;

const NO_ACCOUNT = {
  status: 404, code: 'NO_ACCOUNT',
  message: 'No account uses this email. Check the spelling, or ask your company admin to add you.'
};
const ACCOUNT_INACTIVE = {
  status: 403, code: 'ACCOUNT_INACTIVE',
  message: 'This account is turned off, so its password cannot be reset. Ask your company admin to turn it back on.'
};
const EMAIL_NOT_SENT = {
  status: 503, code: 'EMAIL_NOT_SENT',
  message: 'The reset email could not be sent right now. Try again in a few minutes. If it keeps failing, ask your company admin to set a new password for you.'
};

/** Sends the reset link. Resolves { email, delivery: 'sent' | 'slow' }; throws
 *  NO_ACCOUNT, ACCOUNT_INACTIVE, COMPANY_DISABLED or EMAIL_NOT_SENT. */
exports.sendResetLink = async (rawEmail) => {
  const email = String(rawEmail || '').trim();
  // the address as typed, in any case; an exact match wins if two differ only by case
  const userRes = await db.query(
    `SELECT u.id, u.email, u.is_active, COALESCE(c.is_active, true) AS company_active
       FROM users u
       LEFT JOIN companies c ON c.id = u.company_id
      WHERE lower(u.email) = lower($1)
      ORDER BY (u.email = $1) DESC, u.id
      LIMIT 1`,
    [email]
  );
  if (userRes.rowCount === 0) throw { ...NO_ACCOUNT };

  const user = userRes.rows[0];
  // no reset mail for a disabled company or a turned-off account: the new password couldn't be used
  if (!user.company_active) throw { ...COMPANY_DISABLED };
  if (!user.is_active) throw { ...ACCOUNT_INACTIVE };

  const link = createPasswordLink();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await savePasswordLink(client, user.id, link);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  // the mail server's own answer decides what the person is told
  const sent = sendEmail({
    to: user.email,
    subject: 'Reset your STM Mexa IoT password',
    ...generateResetPasswordEmail(link.url, user.email)
  }).then(() => 'sent', () => 'failed');
  let waited;
  const delivery = await Promise.race([
    sent, new Promise(resolve => { waited = setTimeout(resolve, RESET_MAIL_WAIT_MS, 'slow'); })
  ]).finally(() => clearTimeout(waited));

  if (delivery === 'failed') throw { ...EMAIL_NOT_SENT };
  return { email: user.email, delivery };
};

exports.resetPassword = async (token, password) => {
  // the reset and the first-time setup link hold to the same rules as every other password
  assertPasswordPolicy(password);
  // Hash the incoming raw token before DB lookup
  const hashedToken = hashToken(token);

  const hash = await bcrypt.hash(password, 10);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const owner = await client.query('SELECT user_id FROM password_reset_tokens WHERE token = $1', [hashedToken]);
    if (!owner.rowCount) throw { status: 400, message: 'Invalid or expired token' };
    await lockPasswordLinks(client, owner.rows[0].user_id);
    // Claim the token atomically. Two requests can no longer both read it
    // as unused and set two different passwords from the same reset link.
    const result = await client.query(
      `UPDATE password_reset_tokens SET used = true
        WHERE token = $1 AND expires_at > NOW() AND used = false
        RETURNING user_id`,
      [hashedToken]
    );
    if (!result.rowCount) throw { status: 400, message: 'Invalid or expired token' };
    const userId = result.rows[0].user_id;

    await client.query(
      'UPDATE users SET password_hash = $1, auth_revision = auth_revision + 1 WHERE id = $2',
      [hash, userId]
    );

    // Changing the password invalidates every outstanding setup/reset link.
    await client.query('UPDATE password_reset_tokens SET used = true WHERE user_id = $1 AND used = false', [userId]);

    // revoke all sessions after password change
    await client.query(
      `UPDATE user_sessions SET revoked = true WHERE user_id = $1`,
      [userId]
    );

    await client.query('COMMIT');
    await invalidateUsers([userId]);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
};

exports.logout = async (refreshToken) => {
  if (!refreshToken) return;

  // Hash the incoming raw token before revoking in DB
  const hashedToken = hashToken(refreshToken);

  await db.query(
    `UPDATE user_sessions
     SET revoked = true
     WHERE refresh_token = $1`,
    [hashedToken]
  );
};


/* ─────────────────────────────────────────────────────────
   SELF-SERVICE PROFILE

   Everything above this line answers "who am I logging in as"; this answers
   "what can I see about my own account once I am". Before this,
   GET/PUT /api/users/:id required ADMIN-tier role — a MANAGER, SUPERVISOR or
   OPERATOR had no route to their own profile or their own password at all.
───────────────────────────────────────────────────────── */

exports.getMyProfile = async (userId) => {
  const { rows } = await db.query(
    `SELECT u.id, u.username, u.email, u.mobile, u.user_type, u.company_id,
            u.plant_id, u.last_login_at, u.created_at,
            c.company_name, c.logo_url AS company_logo_url, p.plant_name
       FROM users u
       LEFT JOIN companies c ON c.id = u.company_id
       LEFT JOIN plants    p ON p.id = u.plant_id
      WHERE u.id = $1`,
    [userId]
  );
  if (!rows.length) throw { status: 404, message: 'User not found' };
  return rows[0];
};

/** Profile details are administrator-managed. Keep rejecting legacy clients
 *  at the service boundary without reading or writing account data. */
exports.updateMyProfile = async () => {
  throw {
    status: 403,
    message: 'To update your profile details, contact your Company Admin or Super Admin.'
  };
};

/** Requires the current password — unlike admin-driven resets, a user
 *  changing their own password must prove they still are who they are. */
exports.changeMyPassword = async (userId, currentPassword, newPassword) => {
  if (!currentPassword || !newPassword) {
    throw { status: 400, message: 'Current and new password are required' };
  }
  assertPasswordPolicy(newPassword, 'New password');

  const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!rows.length) throw { status: 404, message: 'User not found' };

  const valid = await bcrypt.compare(currentPassword, rows[0].password_hash);
  /* 400, not 401: the session is fine, a field of the form is wrong. A 401 made
     the web app refresh the session and send the form again (its answer to an
     expired token), and sign the person out if that refresh failed, before it
     could say the password was wrong (7 Dec 2026). */
  if (!valid) throw { status: 400, message: 'Current password is incorrect' };

  const sameAsOld = await bcrypt.compare(newPassword, rows[0].password_hash);
  if (sameAsOld) throw { status: 400, message: 'New password must be different from the current one' };

  const hash = await bcrypt.hash(newPassword, 10);
  await db.query('UPDATE users SET password_hash = $1, auth_revision = auth_revision + 1, updated_at = NOW() WHERE id = $2', [hash, userId]);
  await invalidateUsers([userId]);
};
