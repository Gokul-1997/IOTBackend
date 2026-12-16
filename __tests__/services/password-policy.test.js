/*
 * The password rules (16 Dec 2026): 8 to 64 characters with an uppercase
 * letter, a lowercase letter, a number and a special character, held the same
 * wherever a password is chosen — an admin adding or editing a user, a person
 * changing their own, the reset / setup link. Signing in never checks them.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
jest.mock('bcrypt', () => ({ hash: jest.fn(async p => `hash:${p}`), compare: jest.fn(async () => true) }));
const { mockDb, resetDb } = require('../helpers/mockDb');
const { passwordProblem, assertPasswordPolicy, PASSWORD_MIN, PASSWORD_MAX } = require('../../src/lib/password-policy');
const users = require('../../src/users/user.service');
const auth = require('../../src/auth/auth.service');

beforeEach(() => resetDb());

describe('passwordProblem', () => {
  test.each([
    'Abcdef1!', 'Mexa@2026', 'Night Shift #7a', 'Ünïcode-Pässwörd9', 'P4ss_word', 'a'.repeat(60) + 'B1$!'
  ])('%s meets every rule', pw => {
    expect(passwordProblem(pw)).toBeNull();
    expect(() => assertPasswordPolicy(pw)).not.toThrow();
  });

  test.each([
    ['abcdef1!', 'Password needs an uppercase letter (A-Z)'],
    ['ABCDEF1!', 'Password needs a lowercase letter (a-z)'],
    ['Abcdefg!', 'Password needs a number (0-9)'],
    ['Abcdefg1', 'Password needs a special character (such as ! @ # $ %)'],
    ['Abc 1def', 'Password needs a special character (such as ! @ # $ %)'],   // a space is not one
    ['Ab1!', 'Password needs at least 8 characters'],
    ['abc', 'Password needs at least 8 characters, an uppercase letter (A-Z), a number (0-9) and a special character (such as ! @ # $ %)'],
    ['12345678', 'Password needs an uppercase letter (A-Z), a lowercase letter (a-z) and a special character (such as ! @ # $ %)']
  ])('%s → %s', (pw, message) => {
    expect(passwordProblem(pw)).toBe(message);
  });

  test('the length is counted in characters, and bcrypt\'s 72-byte limit is never passed', () => {
    expect(PASSWORD_MIN).toBe(8);
    expect(PASSWORD_MAX).toBe(64);
    expect(passwordProblem('Aa1!' + 'x'.repeat(60))).toBeNull();                       // 64
    expect(passwordProblem('Aa1!' + 'x'.repeat(61))).toBe('Password must be 64 characters or fewer');
    // 40 characters but 80+ bytes: bcrypt would read only the first 72
    expect(passwordProblem('Aa1!' + 'é'.repeat(36))).toBe('Password must be 64 characters or fewer');
  });

  test('a missing or non-text password is required, never a crash', () => {
    for (const pw of [undefined, null, '', 12345678, {}]) expect(passwordProblem(pw)).toBe('Password is required');
    expect(passwordProblem('', 'New password')).toBe('New password is required');
  });

  test('assertPasswordPolicy throws the API\'s 400 with the sentence', () => {
    expect(() => assertPasswordPolicy('weakpass')).toThrow(expect.objectContaining({ status: 400 }));
    try { assertPasswordPolicy('weakpass', 'New password'); } catch (e) {
      expect(e).toEqual({ status: 400, message: 'New password needs an uppercase letter (A-Z), a number (0-9) and a special character (such as ! @ # $ %)' });
    }
  });
});

describe('every place a password is chosen holds to the rules', () => {
  const admin = { id: 10, is_snt_super: false, company_id: 4, plant_id: null };
  const snt = { id: 1, is_snt_super: true, company_id: null };

  test('adding a user with a weak password is refused before anything is read or written', async () => {
    await expect(users.create({ username: 'setter1', email: 's1@x.com', password: 'password1', role_ids: [7] }, admin))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^Password needs an uppercase letter/) });
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('editing a user with a weak new password is refused — by a company admin or by S&T', async () => {
    for (const who of [admin, snt]) {
      await expect(users.update(22, who, { username: 'Setter One', password: 'short' }))
        .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^Password needs at least 8 characters/) });
    }
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('an empty new password on edit keeps the current one: no password_hash is written', async () => {
    mockDb.queueResponse({}, { rows: [{ id: 22, username: 'Setter One' }], rowCount: 1 }, {});
    await users.update(22, admin, { username: 'Setter One', password: '' }).catch(() => {});
    const update = mockDb.calls().find(c => /UPDATE users SET/.test(c.text));
    expect(update.text).not.toMatch(/password_hash/);
    expect(update.params).not.toContain('hash:');
  });

  test('a strong new password on edit is hashed and saved', async () => {
    mockDb.queueResponse({}, { rows: [{ id: 22, username: 'Setter One' }], rowCount: 1 }, {});
    await users.update(22, admin, { password: 'Setter#2026' }).catch(() => {});
    const update = mockDb.calls().find(c => /UPDATE users SET/.test(c.text));
    expect(update.text).toMatch(/password_hash/);
    expect(update.params).toContain('hash:Setter#2026');
  });

  test('the reset / setup link refuses a weak password and leaves the link usable', async () => {
    await expect(auth.resetPassword('some-link-token', 'newpassword1'))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^Password needs an uppercase letter/) });
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('changing one\'s own password refuses a weak new one before the current is checked', async () => {
    await expect(auth.changeMyPassword(12, 'Current#1', 'NOLOWER1!'))
      .rejects.toMatchObject({ status: 400, message: 'New password needs a lowercase letter (a-z)' });
    expect(mockDb.calls()).toHaveLength(0);
  });
});
