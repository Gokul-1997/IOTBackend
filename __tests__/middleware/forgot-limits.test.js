/*
 * Forgot password says whether an email has an account (17 Dec 2026), so it is
 * held back harder than the rest: 10 requests per address and 5 per email in
 * 15 minutes. The counts live in Redis; here a small in-memory Redis answers
 * the two scripts the store runs (rate-limit-redis: SCRIPT LOAD, then EVALSHA).
 */
const mockCounts = new Map();
jest.mock('../../src/redis', () => ({
  status: 'ready',
  call: jest.fn(async (command, ...args) => {
    if (command === 'SCRIPT') return args[1].includes('INCR') ? 'increment' : 'get';
    if (command === 'EVALSHA') {
      const [sha, , key, , windowMs] = args;
      if (sha === 'get') return [mockCounts.get(key) ?? false, Number(windowMs || 900000)];
      mockCounts.set(key, (mockCounts.get(key) ?? 0) + 1);
      return [mockCounts.get(key), Number(windowMs)];
    }
    throw new Error(`unexpected ${command}`);
  }),
}));

const express = require('express');
const request = require('supertest');
const { forgotAddressLimiter, forgotEmailLimiter } = require('../../src/middleware/rateLimit.middleware');

function app() {
  const a = express();
  a.set('trust proxy', true);
  a.use(express.json());
  a.use('/api/auth/forgot-password', forgotAddressLimiter, forgotEmailLimiter);
  a.post('/api/auth/forgot-password', (_req, res) => res.json({ ok: true }));
  return a;
}
const ask = (a, email, ip = '203.0.113.7') =>
  request(a).post('/api/auth/forgot-password').set('X-Forwarded-For', ip).send({ email });

beforeEach(() => mockCounts.clear());

test('one email: 5 requests in 15 minutes, whatever its case or spaces, from any address', async () => {
  const a = app();
  for (let i = 0; i < 5; i++) {
    expect((await ask(a, i % 2 ? ' Setter1@Ponni-Eng.in ' : 'setter1@ponni-eng.in', `198.51.100.${i}`)).status).toBe(200);
  }
  const sixth = await ask(a, 'SETTER1@ponni-eng.in', '198.51.100.99');
  expect(sixth.status).toBe(429);
  expect(sixth.body).toEqual({ success: false, code: 'TOO_MANY',
    message: 'Too many reset requests for this email. Use the newest email you received, or wait 15 minutes and try again.' });
  // another person's email is not held back by it
  expect((await ask(a, 'quality1@ponni-eng.in', '198.51.100.99')).status).toBe(200);
});

test('one address: 10 different emails in 15 minutes, then it waits — too slow to go through a list', async () => {
  const a = app();
  for (let i = 0; i < 10; i++) expect((await ask(a, `person${i}@ponni-eng.in`)).status).toBe(200);
  const eleventh = await ask(a, 'person10@ponni-eng.in');
  expect(eleventh.status).toBe(429);
  expect(eleventh.body.message).toBe('Too many reset requests from this network. Wait 15 minutes, then try again.');
  // someone at another address is not
  expect((await ask(a, 'person10@ponni-eng.in', '192.0.2.44')).status).toBe(200);
});
