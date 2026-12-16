/*
 * Unit tests for auth.service.login covering:
 *  - missing credentials → 400
 *  - user not found     → 401, the same answer as a wrong password
 *  - inactive account   → 403, but only once the password is right
 *  - locked account     → 403
 *  - bad password       → 401 (and increments failed_login_attempts)
 *  - good password      → returns access+refresh tokens, role list
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash:    jest.fn(async (p) => `hash:${p}`)
}));
jest.mock('jsonwebtoken', () => ({
  sign: jest.fn(() => 'signed-jwt-token'),
  verify: jest.fn()
}));
jest.mock('../../src/utils/nodemailer', () => ({ sendBulkEmails: jest.fn() }));

process.env.JWT_SECRET = 'test-secret';

const bcrypt = require('bcrypt');
const { mockDb, resetDb } = require('../helpers/mockDb');
const auth = require('../../src/auth/auth.service');

const fakeReq = { ip: '1.2.3.4', headers: { 'user-agent': 'jest' } };

beforeEach(() => resetDb());

describe('auth.service.login', () => {
  test('400 when email or password is missing', async () => {
    await expect(auth.login({ email: '', password: '' }, fakeReq))
      .rejects.toMatchObject({ status: 400 });
  });

  test('an unknown email gets the wrong-password answer, after the same bcrypt work', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 });
    bcrypt.compare.mockResolvedValueOnce(false);
    await expect(auth.login({ email: 'x@y.com', password: 'p' }, fakeReq))
      .rejects.toEqual({ status: 401, message: 'Invalid credentials' });
    expect(bcrypt.compare).toHaveBeenCalledWith('p', expect.stringMatching(/^\$2[aby]\$10\$/));
  });

  test('403 when account inactive — once the password is right', async () => {
    mockDb.queueResponse({
      rows: [{ id: 1, password_hash: 'h', is_active: false }],
      rowCount: 1
    });
    bcrypt.compare.mockResolvedValueOnce(true);
    await expect(auth.login({ email: 'x@y.com', password: 'p' }, fakeReq))
      .rejects.toMatchObject({ status: 403, message: /inactive/i });
  });

  test('an inactive account with a wrong password says only "Invalid credentials"', async () => {
    mockDb.queueResponse({
      rows: [{ id: 1, password_hash: 'h', is_active: false }],
      rowCount: 1
    });
    bcrypt.compare.mockResolvedValueOnce(false);
    await expect(auth.login({ email: 'x@y.com', password: 'p' }, fakeReq))
      .rejects.toEqual({ status: 401, message: 'Invalid credentials' });
  });

  test('403 when account locked', async () => {
    const lockUntil = new Date(Date.now() + 60_000).toISOString();
    mockDb.queueResponse({
      rows: [{ id: 1, password_hash: 'h', is_active: true, lock_until: lockUntil }],
      rowCount: 1
    });
    await expect(auth.login({ email: 'x@y.com', password: 'p' }, fakeReq))
      .rejects.toMatchObject({ status: 403, message: /locked/i });
  });

  test('401 on bad password', async () => {
    mockDb.queueResponse({
      rows: [{
        id: 1, email: 'x@y.com', password_hash: 'h',
        is_active: true, failed_login_attempts: 0, lock_until: null
      }],
      rowCount: 1
    });
    bcrypt.compare.mockResolvedValueOnce(false);

    await expect(auth.login({ email: 'x@y.com', password: 'wrong' }, fakeReq))
      .rejects.toMatchObject({ status: 401 });
  });

  test('returns tokens + roles + permissions on success', async () => {
    bcrypt.compare.mockResolvedValueOnce(true);

    mockDb.queueResponse(
      // user lookup
      {
        rows: [{
          id: 1, email: 'x@y.com', username: 'x',
          password_hash: 'h', plant_id: 1, company_id: 4, user_type: 'ADMIN',
          is_active: true, failed_login_attempts: 0, lock_until: null,
          company_logo_url: '/api/files/companies/4/images/company/6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png'
        }],
        rowCount: 1
      },
      // roles
      { rows: [{ role_name: 'ADMIN' }], rowCount: 1 },
      // permissions
      { rows: [{ permission_key: 'dashboard.view' }], rowCount: 1 },
      // company plan
      { rows: [{ plan_code: 'PRO', plan_name: 'Pro', tier: 2,
                 max_users: 10, max_plants: 2, max_machines: 50 }], rowCount: 1 },
      // company_permissions
      { rows: [{ permission_key: 'dashboard.view' }], rowCount: 1 }
    );

    // Transaction queries (inside db.connect()) — BEGIN, UPDATE, INSERT, UPDATE, COMMIT
    mockDb.queueResponse({}, {}, {}, {}, {}, {});

    const out = await auth.login({ email: 'x@y.com', password: 'right' }, fakeReq);

    expect(out.accessToken).toBe('signed-jwt-token');
    expect(out.refreshToken).toEqual(expect.any(String));
    expect(out.refreshToken.length).toBeGreaterThan(40);
    expect(out.user.roles).toEqual(['ADMIN']);
    expect(out.user.permissions).toEqual(['dashboard.view']);
    expect(out.user.plan).toMatchObject({ plan_code: 'PRO', tier: 2 });
    // the company's picture, for the header (3 Dec 2026)
    expect(out.user.company_logo_url).toBe('/api/files/companies/4/images/company/6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png');
    expect(mockDb.calls()[0].text).toMatch(/c\.logo_url AS company_logo_url/);
  });
});


/*
 * Own profile: any authenticated user can view their account and change
 * their password, while profile details are administrator-managed.
 * Before this existed, GET/PUT /api/users/:id required
 * ADMIN-tier role, so a MANAGER/SUPERVISOR/OPERATOR had no way to view their
 * own profile or change their own password.
 */
describe('getMyProfile', () => {
  test('returns the profile joined with company and plant names', async () => {
    mockDb.queueResponse({ rows: [{
      id: 12, username: 'suresh', email: 's@x.com', mobile: null,
      user_type: 'SUPERVISOR', company_id: 4, plant_id: 1,
      last_login_at: null, created_at: '2026-01-01',
      company_name: 'S AND T', plant_name: 'Plant 1'
    }] });
    const p = await auth.getMyProfile(12);
    expect(p.username).toBe('suresh');
    expect(p.company_name).toBe('S AND T');
  });

  test('a deleted user throws 404 rather than returning nothing', async () => {
    mockDb.queueResponse({ rows: [] });
    await expect(auth.getMyProfile(999)).rejects.toMatchObject({ status: 404 });
  });
});

describe('updateMyProfile', () => {
  test.each([
    ['email and mobile changes', { email: 'new@x.com', mobile: '9999999999' }],
    ['clearing mobile', { mobile: null }],
    ['a malformed email', { email: 'not-an-email' }],
    ['administrator-controlled fields', { username: 'new_name', company_id: 9, role_ids: [1] }],
    ['an empty update', {}],
    ['a missing update', undefined],
    ['a null update', null]
  ])('rejects %s without database access', async (_label, body) => {
    await expect(auth.updateMyProfile(12, body)).rejects.toEqual({
      status: 403,
      message: 'To update your profile details, contact your Company Admin or Super Admin.'
    });
    expect(mockDb.query).not.toHaveBeenCalled();
    expect(mockDb.connect).not.toHaveBeenCalled();
  });
});

describe('changeMyPassword', () => {
  beforeEach(() => { bcrypt.compare.mockReset(); });

  test('requires both the current and the new password', async () => {
    await expect(auth.changeMyPassword(12, '', 'NewPass#2026')).rejects.toMatchObject({ status: 400 });
    await expect(auth.changeMyPassword(12, 'oldpass', '')).rejects.toMatchObject({ status: 400 });
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('rejects a new password shorter than 8 characters', async () => {
    await expect(auth.changeMyPassword(12, 'oldpass1', 'Ab#1')).rejects
      .toMatchObject({ status: 400, message: 'New password needs at least 8 characters' });
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('rejects a new password missing an uppercase, a lowercase, a number or a special character (16 Dec 2026)', async () => {
    await expect(auth.changeMyPassword(12, 'oldpass1', 'newpassword1')).rejects.toMatchObject({
      status: 400, message: 'New password needs an uppercase letter (A-Z) and a special character (such as ! @ # $ %)'
    });
    // nothing is read or written for a password the rules refuse
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('a wrong current password is rejected before anything is written', async () => {
    mockDb.queueResponse({ rows: [{ password_hash: 'hash:oldpass1' }] });
    bcrypt.compare.mockResolvedValueOnce(false);
    // 400: the form is wrong, the session is not — a 401 makes the web app refresh and resend
    await expect(auth.changeMyPassword(12, 'wrongpass', 'NewPass#2026'))
      .rejects.toMatchObject({ status: 400, message: 'Current password is incorrect' });
    // only the SELECT ran — no UPDATE for a rejected attempt
    expect(mockDb.calls()).toHaveLength(1);
  });

  test('the new password must differ from the current one', async () => {
    mockDb.queueResponse({ rows: [{ password_hash: 'hash:SamePass#1' }] });
    bcrypt.compare
      .mockResolvedValueOnce(true)   // matches current
      .mockResolvedValueOnce(true);  // new === current
    await expect(auth.changeMyPassword(12, 'SamePass#1', 'SamePass#1'))
      .rejects.toMatchObject({ status: 400 });
  });

  test('a correct current password and a new one succeeds', async () => {
    mockDb.queueResponse({ rows: [{ password_hash: 'hash:oldpass1' }] }, {});
    bcrypt.compare
      .mockResolvedValueOnce(true)   // current password matches
      .mockResolvedValueOnce(false); // new password is not the same as old
    await auth.changeMyPassword(12, 'oldpass1', 'BrandNew#Pass1');
    const { text: sql, params } = mockDb.calls()[1];
    expect(sql).toMatch(/UPDATE users SET password_hash/);
    expect(params[0]).toBe('hash:BrandNew#Pass1');
    expect(params[1]).toBe(12);
  });

  test('a user that no longer exists is reported, not a null-pointer crash', async () => {
    mockDb.queueResponse({ rows: [] });
    await expect(auth.changeMyPassword(999, 'anything1', 'NewPass#2026'))
      .rejects.toMatchObject({ status: 404 });
  });
});

/*
 * Refresh carries the company's current grants.
 *
 * Login sent company_permissions to the browser once and nothing ever
 * updated it — a change made in Manage Access reached a signed-in user only
 * when they signed out and back in. Refresh runs about every 14 minutes for
 * anyone with the app open.
 */
describe('refresh', () => {
  const session = { rows: [{ user_id: 12, expires_at: new Date(Date.now() + 86_400_000), revoked: false,
                             email: 'a@b.com', username: 'a', plant_id: 1, is_active: true }], rowCount: 1 };

  test('returns the current page grants alongside the new token', async () => {
    mockDb.queueResponse(
      session,
      { rows: [{ role_name: 'COMPANY_ADMIN' }] },                         // roles
      { rows: [{ permission_key: 'page:programs:view' }] },               // role permissions
      { rows: [{ company_id: 4, user_type: 'ADMIN' }] },                  // company
      { rows: [{ permission_key: 'page:dashboard:view' }, { permission_key: 'page:reports:view' }] }
    );
    const out = await auth.refresh('raw-refresh-token', fakeReq);
    expect(out.accessToken).toBe('signed-jwt-token');
    expect(out.company_permissions).toEqual(['page:dashboard:view', 'page:reports:view']);
    expect(out.permissions).toEqual(['page:programs:view']);
  });

  test('a page revoked since login is absent — that is the point', async () => {
    mockDb.queueResponse(
      session, { rows: [{ role_name: 'COMPANY_ADMIN' }] }, { rows: [] },
      { rows: [{ company_id: 4, user_type: 'ADMIN' }] },
      { rows: [{ permission_key: 'page:dashboard:view' }] }               // reports is gone
    );
    const out = await auth.refresh('raw-refresh-token', fakeReq);
    expect(out.company_permissions).not.toContain('page:reports:view');
  });

  test('a super admin has no company, so no company query runs and the list is empty', async () => {
    mockDb.queueResponse(
      session, { rows: [{ role_name: 'SNT_SUPER' }] }, { rows: [] },
      { rows: [{ company_id: null, user_type: 'SNT_SUPER' }] }
    );
    const out = await auth.refresh('raw-refresh-token', fakeReq);
    expect(out.company_permissions).toEqual([]);
    expect(mockDb.calls().some(c => /FROM company_permissions/.test(c.text))).toBe(false);
  });

  test('a revoked session is still refused before any of this is read', async () => {
    mockDb.queueResponse({ rows: [{ ...session.rows[0], revoked: true }], rowCount: 1 });
    await expect(auth.refresh('raw-refresh-token', fakeReq)).rejects.toMatchObject({ status: 401 });
    expect(mockDb.calls()).toHaveLength(1);
  });
});
