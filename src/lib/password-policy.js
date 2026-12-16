/**
 * The password rules, the same everywhere a password is chosen (16 Dec 2026):
 * an admin adding or editing a user, a person changing their own, and the
 * reset / first-time setup link. Signing in never checks them, so a password
 * set before these rules keeps working until it is next changed.
 *
 *   - 8 to 64 characters (bcrypt reads only the first 72 bytes, so a longer
 *     password would silently match on its start alone)
 *   - an uppercase letter, a lowercase letter, a number, a special character
 *
 * The web app (shared/password-policy) holds the same rules and shows them as
 * four strength levels while the person types; this file is the guard.
 */
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 64;
const BCRYPT_MAX_BYTES = 72;

const RULES = [
  { need: 'an uppercase letter (A-Z)', test: p => /[A-Z]/.test(p) },
  { need: 'a lowercase letter (a-z)', test: p => /[a-z]/.test(p) },
  { need: 'a number (0-9)', test: p => /[0-9]/.test(p) },
  // anything that is not a letter, a number or a space: ! @ # $ % & * ? …
  { need: 'a special character (such as ! @ # $ %)', test: p => /[^A-Za-z0-9\s]/.test(p) }
];

const list = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** What is wrong with the password, in one sentence; null when it meets every rule. */
function passwordProblem(password, label = 'Password') {
  if (typeof password !== 'string' || password === '') return `${label} is required`;
  const length = [...password].length;
  if (length > PASSWORD_MAX || Buffer.byteLength(password, 'utf8') > BCRYPT_MAX_BYTES) {
    return `${label} must be ${PASSWORD_MAX} characters or fewer`;
  }
  const missing = RULES.filter(r => !r.test(password)).map(r => r.need);
  if (length < PASSWORD_MIN) missing.unshift(`at least ${PASSWORD_MIN} characters`);
  return missing.length ? `${label} needs ${list(missing)}` : null;
}

/** Throws the API's 400 when the password breaks a rule. */
function assertPasswordPolicy(password, label = 'Password') {
  const problem = passwordProblem(password, label);
  if (problem) throw { status: 400, message: problem };
}

module.exports = { PASSWORD_MIN, PASSWORD_MAX, passwordProblem, assertPasswordPolicy };
