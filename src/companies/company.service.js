const db = require('../db');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { sendEmail } = require('../utils/nodemailer');
const { createPasswordLink, savePasswordLink } = require('../lib/password-links');
const { generatePasswordEmail } = require('../utils/nodemailer/emailTemplates/passwordEmail');

/** Longest a new company waits for its admin's welcome email to be accepted by the mail server. */
const WELCOME_WAIT_MS = 20_000;

/**
 * Create a new company + its first admin user.
 * The administrator chooses their password through a single-use setup link.
 * Only SNT_SUPER can call this.
 */
exports.create = async ({ company_code, company_name, contact_email, contact_phone, address, plan_id, admin_username, admin_email }) => {
  if (!company_code || !company_name) {
    throw { status: 400, message: 'company_code and company_name are required' };
  }
  if (!admin_username || !admin_email) {
    throw { status: 400, message: 'Admin username and email are required' };
  }

  // Validate the public URL before creating an account.
  const setupLink = createPasswordLink({ setup: true });
  const welcomeEmail = generatePasswordEmail({ link: setupLink.url, email: admin_email, companyName: company_name, setup: true });
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Check if admin email already exists
    const existingUser = await client.query(`SELECT id FROM users WHERE email = $1`, [admin_email]);
    if (existingUser.rowCount > 0) throw { status: 400, message: 'Admin email already exists' };

    // Create company
    const { rows } = await client.query(
      `INSERT INTO companies (company_code, company_name, contact_email, contact_phone, address)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [company_code, company_name, contact_email || null, contact_phone || null, address || null]
    );
    const company = rows[0];

    if (plan_id) {
      await client.query(
        `INSERT INTO company_plans (company_id, plan_id) VALUES ($1, $2)
       ON CONFLICT (company_id) DO UPDATE SET plan_id = $2, is_active = true`,
        [company.id, plan_id]
      );
    }

    // No usable initial password is disclosed; only the recipient can set it.
    const hash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    const userRes = await client.query(
      `INSERT INTO users (username, email, password_hash, plant_id, company_id, user_type, is_active)
       VALUES ($1, $2, $3, NULL, $4, 'company_user', true)
       RETURNING id, username, email`,
      [admin_username, admin_email, hash, company.id]
    );
    const adminUser = userRes.rows[0];

    // Assign COMPANY_ADMIN role
    const roleRes = await client.query(`SELECT id FROM roles WHERE role_name = 'COMPANY_ADMIN' AND company_id IS NULL`);
    if (roleRes.rowCount > 0) {
      await client.query(
        `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`,
        [adminUser.id, roleRes.rows[0].id]
      );
    }

    // AUTO-GRANT all permissions to the new company (full access)
    // Get all available permissions
    const permRes = await client.query(`SELECT id FROM permissions ORDER BY id`);
    for (const perm of permRes.rows) {
      await client.query(
        `INSERT INTO company_permissions (company_id, permission_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [company.id, perm.id]
      );
    }

    /* The company starts with its own copy of each default role (Supervisor,
       Maintenance, Quality, Setter, HR), limited to what it was just granted.
       Its admin adjusts them from here; S&T takes no action on roles. In the
       same transaction, so a company never exists without them. */
    const defaultRoles = await require('../roles/role.service')
      .createDefaultRolesForCompany(client, company.id);

    await savePasswordLink(client, adminUser.id, setupLink);
    await client.query('COMMIT');

    // Delivery status remains visible to S&T; no password or token is returned.
    const welcome = sendEmail({
      to: admin_email,
      subject: 'Set up your STM Mexa IoT account',
      ...welcomeEmail
    }).then(() => 'sent', err => { console.error('Failed to send admin welcome email:', err.message); return 'failed'; });
    let waited;
    company.welcome_email = await Promise.race([
      welcome, new Promise(resolve => { waited = setTimeout(resolve, WELCOME_WAIT_MS, 'unknown'); })
    ]).finally(() => clearTimeout(waited));

    company.admin_user = adminUser;
    company.default_roles = defaultRoles.map(r => r.role);
    return company;
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') throw { status: 409, message: 'Company code already exists' };
    throw e;
  } finally {
    client.release();
  }
};

/**
 * List all companies with their active plan.
 */
exports.list = async () => {
  const { rows } = await db.query(
    `SELECT c.id, c.company_code, c.company_name, c.contact_email,
            c.contact_phone, c.is_active, c.created_at,
            p.id AS plan_id, p.plan_name, p.plan_code, p.tier,
            COALESCE(cp.max_users,    p.max_users)    AS max_users,
            COALESCE(cp.max_plants,   p.max_plants)   AS max_plants,
            COALESCE(cp.max_machines, p.max_machines) AS max_machines,
            cp.expires_at
     FROM companies c
     LEFT JOIN company_plans cp ON cp.company_id = c.id AND cp.is_active = true
     LEFT JOIN plans p ON p.id = cp.plan_id
     ORDER BY c.company_name`
  );
  return rows;
};

/**
 * Get single company with plan, users count, plants count.
 */
exports.getById = async (id) => {
  const { rows } = await db.query(
    `SELECT c.id, c.company_code, c.company_name, c.contact_email,
            c.contact_phone, c.address, c.logo_url, c.is_active, c.created_at,
            p.id AS plan_id, p.plan_name, p.plan_code, p.tier,
            COALESCE(cp.max_users,    p.max_users)    AS max_users,
            COALESCE(cp.max_plants,   p.max_plants)   AS max_plants,
            COALESCE(cp.max_machines, p.max_machines) AS max_machines,
            cp.expires_at
     FROM companies c
     LEFT JOIN company_plans cp ON cp.company_id = c.id AND cp.is_active = true
     LEFT JOIN plans p ON p.id = cp.plan_id
     WHERE c.id = $1`,
    [id]
  );
  if (!rows.length) throw { status: 404, message: 'Company not found' };

  const company = rows[0];

  // Count current users, plants & machines
  const [usersRes, plantsRes, machinesRes] = await Promise.all([
    db.query(`SELECT COUNT(*) FROM users    WHERE company_id = $1 AND is_active = true`, [id]),
    db.query(`SELECT COUNT(*) FROM plants   WHERE company_id = $1 AND is_active = true`, [id]),
    db.query(`SELECT COUNT(*) FROM machines WHERE company_id = $1 AND is_active = true`, [id])
  ]);
  company.current_users    = parseInt(usersRes.rows[0].count,    10);
  company.current_plants   = parseInt(plantsRes.rows[0].count,   10);
  company.current_machines = parseInt(machinesRes.rows[0].count, 10);

  return company;
};

/* HTTP always reads the current company status. Open sockets also need to
   close when access is disabled; obsolete user cache records are cleaned up. */
async function applyCompanyStatus(companyId, isActive) {
  const { rows } = await db.query(`SELECT id FROM users WHERE company_id = $1`, [companyId]);
  const ids = rows.map(r => r.id);
  await require('../middleware/auth.middleware').forgetUsers(ids);
  if (!isActive) {
    try { require('../lib/realtime').disconnectUsers(ids); }
    catch (error) { console.warn('AUTH socket teardown skipped:', error.message); }
  }
}

/**
 * Update company basic info.
 */
exports.update = async (id, { company_name, contact_email, contact_phone, address, logo_url, is_active }) => {
  const { rows } = await db.query(
    `UPDATE companies
     SET company_name   = COALESCE($1, company_name),
         contact_email  = COALESCE($2, contact_email),
         contact_phone  = COALESCE($3, contact_phone),
         address        = COALESCE($4, address),
         logo_url       = COALESCE($5, logo_url),
         is_active      = COALESCE($6, is_active),
         updated_at     = now()
     WHERE id = $7
     RETURNING *`,
    [company_name, contact_email, contact_phone, address, logo_url, is_active, id]
  );
  if (!rows.length) throw { status: 404, message: 'Company not found' };
  if (is_active !== undefined && is_active !== null) await applyCompanyStatus(rows[0].id, rows[0].is_active);
  return rows[0];
};

/**
 * Assign or change a company's plan.
 * Supports per-company overrides for limits.
 */
/**
 * Assign or change a company's subscription plan.
 *
 * Three things the agreement asks for and this now does:
 *
 *   The plan must be real and active. Assigning a deactivated plan would
 *   leave the company with limits nobody is maintaining, and the quota
 *   middleware would happily enforce them for years.
 *
 *   Custom limits must not exceed what the plan permits. Without that
 *   check, "Bronze with max_machines 999" is accepted and the tiers mean
 *   nothing — the limits are the product, not a suggestion.
 *
 *   Every change is recorded. company_plans holds one row per company and
 *   is upserted, so without a history table each change silently erased
 *   the one before it and no one could say when a company moved tier or
 *   who authorised it.
 */
exports.assignPlan = async (company_id, { plan_id, max_users, max_plants, max_machines, expires_at, note }, changed_by = null) => {
  if (!plan_id) throw { status: 400, message: 'plan_id is required' };

  if (expires_at && Number.isNaN(Date.parse(expires_at))) {
    throw { status: 400, message: 'expires_at must be a valid date' };
  }
  if (expires_at && new Date(expires_at) <= new Date()) {
    throw { status: 400, message: 'expires_at is in the past. A plan cannot be assigned already expired.' };
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    /* Lock the company's current assignment for the duration. Two admins
       changing the plan at once would otherwise both read the same "before"
       state and write two history rows that each claim to follow it. */
    const { rows: currentRows } = await client.query(
      `SELECT plan_id, max_users, max_plants, max_machines
         FROM company_plans WHERE company_id = $1 FOR UPDATE`,
      [company_id]
    );
    const before = currentRows[0] || null;

    const { rows: planRows } = await client.query(
      `SELECT id, plan_name, is_active, max_users, max_plants, max_machines
         FROM plans WHERE id = $1`,
      [plan_id]
    );
    const plan = planRows[0];
    if (!plan) throw { status: 404, message: 'Plan not found' };
    if (!plan.is_active) {
      throw { status: 400, message: `The ${plan.plan_name} plan is no longer available.` };
    }

    /* A custom limit above the plan's ceiling is rejected rather than
       silently clamped: an admin who typed 999 should be told the plan does
       not allow it, not left believing it was applied. */
    const checkLimit = (label, value, ceiling) => {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw { status: 400, message: `${label} must be a whole number` };
      }
      if (ceiling != null && n > Number(ceiling)) {
        throw {
          status: 400,
          message: `${label} of ${n} exceeds the ${plan.plan_name} plan maximum of ${ceiling}.`
        };
      }
      return n;
    };

    const users    = checkLimit('Users limit',    max_users,    plan.max_users);
    const plants   = checkLimit('Plants limit',   max_plants,   plan.max_plants);
    const machines = checkLimit('Machines limit', max_machines, plan.max_machines);

    const { rows } = await client.query(
      `INSERT INTO company_plans (company_id, plan_id, max_users, max_plants, max_machines, expires_at, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, true)
       ON CONFLICT (company_id) DO UPDATE SET
         plan_id = $2,
         max_users = $3,
         max_plants = $4,
         max_machines = $5,
         expires_at = $6,
         is_active = true
       RETURNING *`,
      [company_id, plan_id, users, plants, machines, expires_at || null]
    );

    await client.query(
      `INSERT INTO company_plan_history
         (company_id, plan_id, max_users, max_plants, max_machines, expires_at,
          previous_plan_id, previous_max_users, previous_max_plants, previous_max_machines,
          changed_by, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [company_id, plan_id, users, plants, machines, expires_at || null,
       before?.plan_id ?? null, before?.max_users ?? null,
       before?.max_plants ?? null, before?.max_machines ?? null,
       changed_by, note || null]
    );

    await client.query('COMMIT');
    return rows[0];
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
};

/** The audit trail for one company's plan, most recent change first. */
/**
 * What a company is using, against what its plan allows.
 *
 * The limits are resolved exactly as quota.middleware resolves them —
 * company_plans overrides first, the plan's own ceiling second — so a
 * screen showing "18 of 20 machines" agrees with the answer a create call
 * will actually give. An expired or inactive assignment grants nothing,
 * which is why `plan_active` is reported rather than inferred from dates
 * by the caller.
 *
 * Counts are of active rows only, matching what the quota check counts.
 */
exports.getUsage = async (company_id) => {
  const { rows } = await db.query(
    `SELECT c.id, c.company_name,
            p.id   AS plan_id,
            p.plan_name,
            cp.expires_at,
            (cp.id IS NOT NULL
               AND cp.is_active
               AND (cp.expires_at IS NULL OR cp.expires_at > NOW())) AS plan_active,
            COALESCE(cp.max_users,    p.max_users)    AS max_users,
            COALESCE(cp.max_plants,   p.max_plants)   AS max_plants,
            COALESCE(cp.max_machines, p.max_machines) AS max_machines,
            (SELECT COUNT(*) FROM users    u  WHERE u.company_id  = c.id AND u.is_active)::int  AS users_used,
            (SELECT COUNT(*) FROM plants   pl WHERE pl.company_id = c.id AND pl.is_active)::int AS plants_used,
            (SELECT COUNT(*) FROM machines m  WHERE m.company_id  = c.id AND m.is_active)::int  AS machines_used
       FROM companies c
       LEFT JOIN company_plans cp ON cp.company_id = c.id AND cp.is_active = true
       LEFT JOIN plans p ON p.id = cp.plan_id
      WHERE c.id = $1`,
    [company_id]
  );
  if (!rows.length) throw { status: 404, message: 'Company not found' };

  const r = rows[0];
  /* A limit of 0 or null means unlimited, the same reading quota.middleware
     takes ("if (!limit || limit <= 0) return next()"). Reporting it as 0
     would show every company as instantly over its limit. */
  const pct = (used, max) => (!max || Number(max) <= 0) ? null
    : Math.min(100, Math.round((Number(used) / Number(max)) * 100));

  return {
    ...r,
    users_pct:    pct(r.users_used, r.max_users),
    plants_pct:   pct(r.plants_used, r.max_plants),
    machines_pct: pct(r.machines_used, r.max_machines)
  };
};

exports.getPlanHistory = async (company_id, { page = 1, limit = 20 } = {}) => {
  const pageNum  = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 20));
  const offset   = (pageNum - 1) * limitNum;

  const [dataRes, countRes] = await Promise.all([
    db.query(
      `SELECT h.id, h.changed_at, h.note,
              h.max_users, h.max_plants, h.max_machines, h.expires_at,
              h.previous_max_users, h.previous_max_plants, h.previous_max_machines,
              p.plan_name  AS plan_name,
              pp.plan_name AS previous_plan_name,
              u.username   AS changed_by_name
         FROM company_plan_history h
         LEFT JOIN plans p  ON p.id  = h.plan_id
         LEFT JOIN plans pp ON pp.id = h.previous_plan_id
         LEFT JOIN users u  ON u.id  = h.changed_by
        WHERE h.company_id = $1
        ORDER BY h.changed_at DESC, h.id DESC
        LIMIT $2 OFFSET $3`,
      [company_id, limitNum, offset]
    ),
    db.query(`SELECT COUNT(*)::int AS total FROM company_plan_history WHERE company_id = $1`, [company_id])
  ]);

  const total = countRes.rows[0].total;
  return {
    data: dataRes.rows, total, page: pageNum, limit: limitNum,
    totalPages: Math.max(1, Math.ceil(total / limitNum))
  };
};

/**
 * Get plan features (allowed pages) for a company.
 */
exports.getPlanFeatures = async (company_id) => {
  const { rows } = await db.query(
    `SELECT pf.feature_key, pf.is_enabled
     FROM company_plans cp
     JOIN plan_features pf ON pf.plan_id = cp.plan_id
     WHERE cp.company_id = $1 AND cp.is_active = true`,
    [company_id]
  );
  return rows;
};

/**
 * Get all permissions assigned to a company (page:module:action).
 * Returns grouped by module for the UI.
 */
exports.getCompanyPermissions = async (company_id) => {
  const { rows } = await db.query(
    `SELECT p.id, p.permission_key, p.description
     FROM company_permissions cp
     JOIN permissions p ON p.id = cp.permission_id
     WHERE cp.company_id = $1
     ORDER BY p.permission_key`,
    [company_id]
  );
  return rows;
};

/**
 * Assign page permissions to a company.
 * Super user selects which pages/actions the company can access.
 * permission_ids = array of permission IDs to grant.
 */
/**
 * Replace the page access a company has been granted.
 *
 * This is the write side of "Manage Access" — what S&T decides a company has
 * paid for. It used to DELETE every company_permissions row and re-insert
 * whatever ids arrived, which had four problems:
 *
 *   - nothing validated the ids. An unknown id failed on a foreign key
 *     halfway through and surfaced as a bare 500; a missing or non-array
 *     body threw a TypeError after the DELETE had already run.
 *   - a company that did not exist reported success.
 *   - the modal only knows page permissions, but the DELETE wiped every row,
 *     including any non-page grants a company held.
 *   - revoking a page changed nothing that enforces it: the roles inside the
 *     company kept the permission, so the revocation was cosmetic. A company
 *     admin could not GRANT the page again (role.service checks new grants
 *     against this table), but every role that already held it kept it.
 *
 * Now: validated, a diff against the current page grants (unchanged rows keep
 * their original granted_by/granted_at), and a revoke cascades to the
 * company's OWN roles. System roles are shared by every tenant, so their
 * permissions cannot be narrowed per company — the response says how many
 * role grants were removed so the caller is not left assuming more than
 * happened.
 *
 * An empty selection is refused. The frontend reads a company with no grants
 * as "fresh, unrestricted" (auth.service.ts: companyPerms.length === 0),
 * so saving nothing would not revoke everything — it would silently grant
 * everything.
 */
exports.assignCompanyPermissions = async (company_id, permission_ids, granted_by) => {
  if (!Array.isArray(permission_ids)) {
    throw { status: 400, message: 'permission_ids must be a list of permission ids' };
  }
  const wanted = [...new Set(permission_ids.map(Number))];
  if (wanted.some(n => !Number.isInteger(n) || n <= 0)) {
    throw { status: 400, message: 'permission_ids must be positive whole numbers' };
  }
  if (wanted.length === 0) {
    throw {
      status: 400, code: 'EMPTY_ACCESS',
      message: 'Select at least one page. A company with no access selected is treated as unrestricted, ' +
               'not as locked out — deactivate the company to lock it out.'
    };
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Locks the row so two simultaneous saves serialise, and is the
    // existence check: previously a made-up company id reported success.
    const { rows: co } = await client.query('SELECT id FROM companies WHERE id = $1 FOR UPDATE', [company_id]);
    if (!co.length) throw { status: 404, message: 'Company not found' };

    const { rows: valid } = await client.query(
      `SELECT id FROM permissions WHERE id = ANY($1::int[]) AND permission_key LIKE 'page:%'`,
      [wanted]
    );
    const validIds = new Set(valid.map(r => r.id));
    const unknown = wanted.filter(id => !validIds.has(id));
    if (unknown.length) {
      throw { status: 400, message: `Not a page permission: ${unknown.join(', ')}` };
    }

    // Only page permissions are managed here — legacy API keys (machine.view
    // and the like) are not in the catalogue the modal offers, so they are
    // neither read nor deleted.
    const { rows: cur } = await client.query(
      `SELECT cp.permission_id
         FROM company_permissions cp
         JOIN permissions p ON p.id = cp.permission_id
        WHERE cp.company_id = $1 AND p.permission_key LIKE 'page:%'`,
      [company_id]
    );
    const current   = new Set(cur.map(r => r.permission_id));
    const wantedSet = new Set(wanted);
    const added     = wanted.filter(id => !current.has(id));
    const removed   = [...current].filter(id => !wantedSet.has(id));

    if (removed.length) {
      await client.query(
        `DELETE FROM company_permissions WHERE company_id = $1 AND permission_id = ANY($2::int[])`,
        [company_id, removed]
      );
    }
    if (added.length) {
      await client.query(
        `INSERT INTO company_permissions (company_id, permission_id, granted_by)
         SELECT $1, unnest($2::int[]), $3
         ON CONFLICT DO NOTHING`,
        [company_id, added, granted_by || null]
      );
    }

    let revokedFromRoles = 0;
    if (removed.length) {
      const r = await client.query(
        `DELETE FROM role_permissions rp
          USING roles ro
          WHERE rp.role_id = ro.id
            AND ro.company_id = $1
            AND ro.is_system = false
            AND rp.permission_id = ANY($2::int[])
          RETURNING rp.role_id`,
        [company_id, removed]
      );
      revokedFromRoles = r.rowCount || 0;

      /* A removed page also takes away the older API keys it needed
         (machine.view and the like), or the role-only routes that check
         those would keep answering for a page the company no longer has. */
      if (r.rows.length) {
        await require('../roles/role.service')
          .rederiveLegacyKeys(client, r.rows.map(x => x.role_id));
      }
    }

    const { rows: affectedUsers } = added.length || removed.length
      ? await client.query('UPDATE users SET auth_revision = auth_revision + 1 WHERE company_id = $1 RETURNING id', [company_id])
      : { rows: [] };
    await client.query('COMMIT');
    await require('../lib/auth-revision').invalidateUsers(affectedUsers.map(user => user.id));

    // access.middleware caches a company's grants for up to a minute; without
    // this a revoke would keep working until it expired.
    await require('../middleware/access.middleware').invalidateCompanyGrants(company_id);

    return {
      company_id,
      permission_count: wanted.length,
      granted: added.length,
      revoked: removed.length,
      revoked_from_roles: revokedFromRoles
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
};

/**
 * The company's own picture, set by its company admin (3 Dec 2026, the user:
 * "profile picture of the customer company"): uploaded first
 * (POST /api/upload/company), its reference saved here, or null to remove it.
 * Shown in the header of every page for the company's people.
 */
exports.setOwnPicture = async (user, logoUrl) => {
  const company_id = Number(user?.company_id);
  const { rows: [company] } = await db.query('SELECT logo_url FROM companies WHERE id = $1', [company_id]);
  if (!company) throw { status: 404, message: 'Company not found' };
  const logo_url = await require('../files/media.service')
    .validatePictureReference({ user, imageUrl: logoUrl, kind: 'company', existingUrl: company.logo_url });
  await db.query('UPDATE companies SET logo_url = $1, updated_at = NOW() WHERE id = $2', [logo_url, company_id]);
  return { logo_url };
};

/**
 * Delete (soft-deactivate) a company.
 */
exports.remove = async (id) => {
  const { rowCount } = await db.query(
    `UPDATE companies SET is_active = false, updated_at = now() WHERE id = $1`,
    [id]
  );
  if (!rowCount) throw { status: 404, message: 'Company not found' };
  await applyCompanyStatus(id, false);
};

/*
 * Permanently delete a company and everything it owns (1 Dec 2026, the user:
 * "super admin company delete not working — why?").
 *
 * It deleted the company's users, roles, permissions and plan, then the
 * company row, and the database refused: quality entries its people had
 * entered, its machine photos, gateways, ingest gaps and more still pointed
 * at the rows being deleted, through keys with no ON DELETE rule. The person
 * saw "Something went wrong on the server", while the dialog promised "all
 * machines, shifts and operators, all of its data".
 *
 * Now the database says what points at what, so a table added by a later
 * migration is covered without a list kept by hand. One transaction, all or
 * nothing:
 *   - machine history in TimescaleDB tables goes first, matched on the column
 *     the table is compressed by (machine or company), so only this company's
 *     compressed batches are touched, never a whole table decompressed;
 *   - every other table with a company_id loses this company's rows, each row
 *     pointing at one being deleted going first, all the way down. Tables with
 *     delete triggers go after their neighbours (the program-gateway guard
 *     checks that no job is still open), and rows a trigger writes on the way
 *     (the energy queue) are cleared before their parent goes;
 *   - a row of another company is never deleted: one pointing here stops the
 *     delete and the table is named;
 *   - a key declared ON DELETE RESTRICT is a deliberate stop (an on-premise
 *     licence), and the company holding an S&T super admin cannot be deleted.
 *     The person is told why and nothing is deleted.
 * Its people are signed out and its machine photos leave storage after the
 * commit.
 */
const qi = name => `"${String(name).replace(/"/g, '""')}"`;
const col = (table, name) => `${qi(table)}.${qi(name)}`;
const words = table => String(table || 'another table').replace(/_/g, ' ');
const LICENCE = 'This company has an on-premise licence. Revoke the licence before deleting the company.';
const REFUSALS = { deployment_licenses: LICENCE, deployment_license_events: LICENCE };
const refused = message => ({ status: 409, code: 'COMPANY_DELETE_REFUSED', message });
const stoppedBy = table => refused(REFUSALS[table] || `The company cannot be deleted while it still has ${words(table)}. Nothing was deleted.`);

/**
 * What the database says about itself, read before the delete begins (a failed
 * look at TimescaleDB must not end the transaction): every foreign key with its
 * ON DELETE rule (a no action, r restrict, c cascade, n set null, d set default),
 * and per table whether it has a company_id, an integer machine_id, a row
 * delete trigger, whether this login may delete from it, and, for a
 * hypertable, whether it is compressed and by which columns.
 */
async function schemaOf(client) {
  const { rows: keys } = await client.query(`
    SELECT child.relname::text AS child, parent.relname::text AS parent, con.confdeltype::text AS rule,
           array_agg(ca.attname::text ORDER BY k.ord) AS child_cols,
           array_agg(pa.attname::text ORDER BY k.ord) AS parent_cols,
           array_agg(ca.attnotnull ORDER BY k.ord) AS child_notnull
      FROM pg_constraint con
      JOIN pg_class child  ON child.oid  = con.conrelid
      JOIN pg_class parent ON parent.oid = con.confrelid
      JOIN pg_namespace cn ON cn.oid = child.relnamespace  AND cn.nspname = 'public'
      JOIN pg_namespace pn ON pn.oid = parent.relnamespace AND pn.nspname = 'public'
      CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(child_att, parent_att, ord)
      JOIN pg_attribute ca ON ca.attrelid = con.conrelid  AND ca.attnum = k.child_att
      JOIN pg_attribute pa ON pa.attrelid = con.confrelid AND pa.attnum = k.parent_att
     WHERE con.contype = 'f' AND NOT child.relispartition
     GROUP BY con.oid, child.relname, parent.relname, con.confdeltype
     ORDER BY child.relname, con.oid`);
  const { rows } = await client.query(`
    SELECT c.relname::text AS name,
           has_table_privilege(c.oid, 'DELETE') AS deletable,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                     AND a.attname = 'company_id') AS company,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                     AND a.attname = 'machine_id' AND a.atttypid IN ('int2'::regtype, 'int4'::regtype, 'int8'::regtype)) AS machine,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                     AND a.attname = 'storage_key') AS storage_key,
           EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                     AND (t.tgtype::int & 9) = 9) AS triggered
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
     ORDER BY c.relname`);
  const tables = new Map(rows.map(t => [t.name, { ...t, hyper: null }]));
  try {
    const { rows: hyper } = await client.query(`
      SELECT hypertable_name::text AS name, compression_enabled AS compressed
        FROM timescaledb_information.hypertables WHERE hypertable_schema = 'public'`);
    for (const h of hyper) if (tables.has(h.name)) tables.get(h.name).hyper = { compressed: !!h.compressed, segmentby: null };
  } catch (e) {
    if (e.code !== '3F000' && e.code !== '42P01') console.warn('[company] hypertables not read:', e.message);
    return { keys, tables };                                     // no TimescaleDB: plain tables only
  }
  try {
    const { rows: settings } = await client.query(`
      SELECT hypertable_name::text AS name, array_agg(attname::text ORDER BY segmentby_column_index) AS segmentby
        FROM timescaledb_information.compression_settings
       WHERE hypertable_schema = 'public' AND segmentby_column_index IS NOT NULL
       GROUP BY hypertable_name`);
    for (const t of tables.values()) if (t.hyper) t.hyper.segmentby = [];
    for (const s of settings) if (tables.get(s.name)?.hyper) tables.get(s.name).hyper.segmentby = s.segmentby;
  } catch (e) {
    console.warn('[company] compression settings not read; compressed tables keep the decompression limit:', e.message);
  }
  return { keys, tables };
}

/** The company's machines as an SQL list, read once at the start (the company row is locked, so none is added meanwhile). */
const machineList = ids => `(${ids.filter(Number.isSafeInteger).join(', ') || 'NULL'})`;

/** Rows of `table` that are not another company's: its company_id is this one (or none), or its machine is. */
function ownRows(ctx, table) {
  const t = ctx.schema.tables.get(table);
  if (table === 'companies') return `${col(table, 'id')} = $1 AND `;
  if (t?.company) return `(${col(table, 'company_id')} = $1 OR ${col(table, 'company_id')} IS NULL) AND `;
  if (t?.machine) return `(${col(table, 'machine_id')} IS NULL OR ${col(table, 'machine_id')} IN ${machineList(ctx.machines)}) AND `;
  return '';
}

/** A built statement with the company id as $1 where it is used (rows kept by machine id alone do not use it). */
const run = (ctx, sql) => ctx.client.query(sql, /\$1(?!\d)/.test(sql) ? [ctx.id] : []);

async function exists(ctx, table, where) {
  const { rows } = await run(ctx, `SELECT 1 FROM ${qi(table)} WHERE ${where} LIMIT 1`);
  return rows.length > 0;
}

/**
 * Delete the rows of `table` matching `where`, every row pointing at them first.
 * ON DELETE SET NULL / SET DEFAULT is left to the database; RESTRICT stops the
 * whole delete with the reason. A hypertable's rows went first (by machine), and
 * a table this login may not delete from is left to its key's own rule. Children
 * with delete triggers go after their siblings, and rows a trigger wrote on the
 * way are cleared before this table's DELETE. Two tables pointing at each other
 * (a program job and the backup file it made) cannot go one before the other:
 * the reference back up the walk is cleared first. A self-reference goes in the
 * one DELETE.
 */
async function purge(ctx, table, where, path = new Set()) {
  const { keys, tables } = ctx.schema;
  const walkable = name => { const t = tables.get(name); return !!t && t.deletable && !t.hyper; };
  const inner = new Set(path).add(table);
  const pointing = keys.filter(k => k.parent === table && k.child !== table && k.rule !== 'n' && k.rule !== 'd');
  const children = pointing.filter(k => !path.has(k.child))
    .sort((a, b) => Number(!!tables.get(a.child)?.triggered) - Number(!!tables.get(b.child)?.triggered));
  const rowsOf = k => `${ownRows(ctx, k.child)}(${k.child_cols.map(c => col(k.child, c)).join(', ')}) IN `
    + `(SELECT ${k.parent_cols.map(c => col(table, c)).join(', ')} FROM ${qi(table)} WHERE ${where})`;
  for (const k of pointing.filter(k => path.has(k.child))) {
    if (k.rule === 'r') {
      if (await exists(ctx, k.child, rowsOf(k))) throw stoppedBy(k.child);
      continue;
    }
    const nullable = k.child_cols.filter((c, i) => !k.child_notnull[i]);
    if (walkable(k.child) && nullable.length) {
      await run(ctx, `UPDATE ${qi(k.child)} SET ${qi(nullable[nullable.length - 1])} = NULL WHERE ${rowsOf(k)}`);
    }
  }
  const triggersBefore = ctx.triggerRuns;
  for (const k of children) {
    if (k.rule !== 'r' && !walkable(k.child)) continue;
    if (!(await exists(ctx, k.child, rowsOf(k)))) continue;           // nothing there: nothing below it either
    if (k.rule === 'r') throw stoppedBy(k.child);
    await purge(ctx, k.child, rowsOf(k), inner);
  }
  if (ctx.triggerRuns !== triggersBefore) {
    for (const k of children) {
      if (k.rule !== 'r' && walkable(k.child) && await exists(ctx, k.child, rowsOf(k))) await purge(ctx, k.child, rowsOf(k), inner);
    }
  }
  const { rowCount } = await run(ctx, `DELETE FROM ${qi(table)} WHERE ${where}`);
  if (rowCount && tables.get(table)?.triggered) ctx.triggerRuns += 1;
}

/* TimescaleDB stops a delete that would decompress more than its limit of rows
   (100 000 by default). Lifted only while every match is on a compressed-by
   column: then only this company's batches can be touched. */
async function decompressionLimit(ctx, lifted) {
  if (!ctx.timescale) return;
  await ctx.client.query(lifted
    ? 'SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction = 0'
    : 'SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction TO DEFAULT');
}

/** A hypertable's rows of the company: by company, by machine, or both — whichever it is compressed by. */
async function purgeHypertable(ctx, name, t, machines) {
  const { client, id } = ctx;
  const { compressed, segmentby } = t.hyper;
  const batchWide = c => !compressed || (!!segmentby && segmentby.includes(c));
  const byCompany = t.company && batchWide('company_id');
  const byMachine = t.machine && batchWide('machine_id');
  await decompressionLimit(ctx, byCompany || byMachine);
  if (byCompany || (!byMachine && t.company)) await client.query(`DELETE FROM ${qi(name)} WHERE ${col(name, 'company_id')} = $1`, [id]);
  if (byMachine || (!byCompany && !t.company && t.machine)) {
    for (const machine of machines) await client.query(`DELETE FROM ${qi(name)} WHERE ${col(name, 'machine_id')} = $1`, [machine]);
  }
}

async function purgeCompany(ctx) {
  const { client, schema: { keys, tables }, id } = ctx;
  const ours = name => { const t = tables.get(name); return !!t && t.deletable && !t.hyper; };

  // a RESTRICT key on one of the company's own rows is a stop: asked first, never swept past
  const stops = keys.filter(k => k.rule === 'r' && (k.parent === 'companies' || tables.get(k.parent)?.company));
  for (const k of stops) {
    const parentRows = k.parent === 'companies' ? `${col('companies', 'id')} = $1` : `${col(k.parent, 'company_id')} = $1`;
    const where = `(${k.child_cols.map(c => col(k.child, c)).join(', ')}) IN (SELECT ${k.parent_cols.map(c => col(k.parent, c)).join(', ')} FROM ${qi(k.parent)} WHERE ${parentRows})`;
    if (await exists(ctx, k.child, where)) throw stoppedBy(k.child);
  }
  const stopped = new Set(stops.map(k => k.child));
  const machines = tables.has('machines')
    ? (await client.query('SELECT id FROM machines WHERE company_id = $1 ORDER BY id', [id])).rows.map(r => Number(r.id))
    : [];
  ctx.machines = machines;

  // 1. machine history in hypertables
  for (const [name, t] of tables) {
    if (t.hyper && t.deletable && (t.company || t.machine) && !stopped.has(name)) await purgeHypertable(ctx, name, t, machines);
  }
  await decompressionLimit(ctx, false);

  // 2. table by table: every table with a company_id, and rows kept by machine id with no key to
  //    machines to reach them by (or no company set); tables with delete triggers after the rest,
  //    then the company itself
  const keyedToMachines = name => keys.some(k => k.child === name && k.parent === 'machines' && k.child_cols.length === 1 && k.child_cols[0] === 'machine_id');
  const units = [];
  for (const [name, t] of tables) {
    if (!ours(name) || stopped.has(name)) continue;
    if (t.company) units.push({ table: name, triggered: t.triggered, where: `${col(name, 'company_id')} = $1` });
    if (t.machine && name !== 'machines' && machines.length && !keyedToMachines(name)) {
      units.push({ table: name, triggered: t.triggered, where: `${ownRows(ctx, name)}${col(name, 'machine_id')} IN ${machineList(machines)}` });
    }
  }
  units.sort((a, b) => Number(a.triggered) - Number(b.triggered));            // stable: by name within each
  units.push({ table: 'companies', where: `${col('companies', 'id')} = $1` });
  await inTurns(ctx, units);
}

/* A database rule can refuse a table whose turn came too early: the program-
   gateway guard refuses while one of the machine's jobs is still open, and a
   row another table holds stops its parent until that table's turn. Such a
   table is undone to its savepoint and tried again after the rest; when a
   whole round deletes nothing more, the first refusal of that round stands. */
const IN_TURN = new Set(['23503', '23502', '23514', 'P0001', '55000']);
async function inTurns(ctx, units) {
  const { client } = ctx;
  for (let pending = units; pending.length;) {
    const later = [];
    let reason = null;
    for (const unit of pending) {
      if (unit.table !== 'companies' && !(await exists(ctx, unit.table, unit.where))) continue;
      await client.query('SAVEPOINT company_delete_step');
      try {
        await purge(ctx, unit.table, unit.where);
        await client.query('RELEASE SAVEPOINT company_delete_step');
      } catch (e) {
        if (!IN_TURN.has(e?.code)) throw e;
        await client.query('ROLLBACK TO SAVEPOINT company_delete_step');
        await client.query('RELEASE SAVEPOINT company_delete_step');
        later.push(unit);
        reason = reason || e;
      }
    }
    if (later.length === pending.length) throw reason;
    pending = later;
  }
}

const SNT_ACCOUNTS = `SELECT COUNT(*)::int AS n FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.role_name = 'SNT_SUPER'`;

exports.permanentDelete = async (rawId) => {
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) throw { status: 400, message: 'Company id is not valid' };
  const client = await db.connect();
  let userIds = [];
  let photos = [];
  try {
    const schema = await schemaOf(client);
    const ctx = { client, schema, id, machines: [], timescale: [...schema.tables.values()].some(t => t.hyper), triggerRuns: 0 };
    await client.query('BEGIN');
    // waits a little for a row someone is writing, never for ever; a very large company may take minutes
    await client.query(`SET LOCAL lock_timeout = '15s'`);
    await client.query(`SET LOCAL statement_timeout = '10min'`);
    const { rows: [company] } = await client.query('SELECT id FROM companies WHERE id = $1 FOR UPDATE', [id]);
    if (!company) throw { status: 404, message: 'Company not found' };

    const { rows: snt } = await client.query(
      `SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
        WHERE u.company_id = $1 AND r.role_name = 'SNT_SUPER' LIMIT 1`, [id]);
    if (snt.length) throw refused('This company holds an S&T super admin account, so it cannot be deleted.');
    const sntBefore = (await client.query(SNT_ACCOUNTS)).rows[0].n;

    userIds = (await client.query('SELECT id FROM users WHERE company_id = $1', [id])).rows.map(u => u.id);
    if (schema.tables.get('media_assets')?.storage_key) {
      photos = (await client.query('SELECT storage_key FROM media_assets WHERE company_id = $1', [id])).rows.map(r => r.storage_key);
    }

    await purgeCompany(ctx);

    // nothing of S&T may go with a company, even through a key's own CASCADE
    if ((await client.query(SNT_ACCOUNTS)).rows[0].n < sntBefore) {
      throw refused('Deleting this company would remove an S&T super admin account, so nothing was deleted.');
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw deleteError(e, id);
  } finally {
    client.release();
  }
  // signed-in people of the company are signed out; its photos leave storage (a file left behind is only space)
  await require('../lib/auth-revision').invalidateUsers(userIds).catch(err => console.error('[company] sign-out after delete:', err.message));
  const storage = require('../files/local-storage');
  for (const key of photos) {
    const at = String(key).lastIndexOf('/');
    if (at <= 0) continue;
    await storage.remove(key.slice(0, at), key.slice(at + 1)).catch(err => console.error('[company] photo not removed:', key, err.message));
  }
};

/** What the person is told when the database stops the delete; the details go to the log. */
function deleteError(e, id) {
  if (e?.status) return e;
  const at = e?.table ? words(e.table) : 'another table';
  const log = reason => console.error(`[company] permanent delete stopped: ${reason}`, { company: id, code: e.code, table: e.table, constraint: e.constraint, detail: e.detail, where: e.where, message: e.message });
  switch (e?.code) {
    case '23503':
      log('a row still points at the company');
      return refused(`The company cannot be deleted: rows in ${at} still point at its records. Nothing was deleted.`);
    case '23502': case '23514': case 'P0001': case '55000':
      log('a database rule');
      return refused(`The company cannot be deleted: a database rule on ${at} stopped it. Nothing was deleted.`);
    case '53400':
      log('the TimescaleDB decompression limit');
      return refused('The company cannot be deleted in one step: its compressed machine history is too large. Nothing was deleted.');
    case '55P03':
      return { status: 409, code: 'COMPANY_BUSY', message: 'Its records are being written right now. Nothing was deleted — try again in a minute.' };
    case '57014':
      return { status: 503, expose: true, code: 'COMPANY_DELETE_SLOW', message: 'Deleting this company’s data took too long. Nothing was deleted — try again, or deactivate it instead.' };
    default:
      return e;
  }
}

exports._internal = { ownRows, machineList, deleteError, schemaOf, purgeCompany };
