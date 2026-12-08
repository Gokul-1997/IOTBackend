/*
 * GET /api/charts/timeline — the Shift Timeline on the Charts page, for any
 * shift on any date or a whole day (8 Dec 2026).
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const request = require('supertest');
const { mockDb, resetDb } = require('../helpers/mockDb');
const { fakeUser } = require('../helpers/testApp');

beforeEach(() => resetDb());

function app(user = fakeUser({ plant_id: null }), grants = []) {
  jest.resetModules();
  jest.doMock('../../src/middleware/auth.middleware', () => (req, res, next) => {
    if (!user) return res.status(401).json({ message: 'Unauthorized' });
    req.user = user; next();
  });
  jest.doMock('../../src/redis', () => ({ get: jest.fn(async () => JSON.stringify(grants)), set: jest.fn() }));
  jest.doMock('../../src/db', () => mockDb);
  const express = require('express');
  const instance = express();
  instance.use(express.json());
  instance.use('/api/charts', require('../../src/charts/charts.routes'));
  instance.use(require('../../src/middleware/error.middleware'));
  return instance;
}

const shift = { id: 5, shift_code: 'S1', shift_name: 'Morning', start_time: '08:00:00', end_time: '20:00:00', break_minutes: 60 };

test('a machine is required', async () => {
  const res = await request(app()).get('/api/charts/timeline?date=2026-09-24');
  expect(res.status).toBe(400);
  expect(mockDb.calls()).toHaveLength(0);
});

test('a bad date is a 400 with the reason, not a 500', async () => {
  const res = await request(app()).get('/api/charts/timeline?machine_id=25&date=2026-02-31');
  expect(res.status).toBe(400);
  expect(res.body.message).toMatch(/not a valid date/);
});

test('another company\'s machine is a 404', async () => {
  mockDb.queueResponse({ rows: [] });
  const res = await request(app()).get('/api/charts/timeline?machine_id=25&date=2026-09-24');
  expect(res.status).toBe(404);
  expect(mockDb.calls()[0].params).toEqual([25, 4]);
});

test('another company\'s shift is a 404', async () => {
  mockDb.queueResponse({ rows: [{ id: 25 }] }, { rows: [] });
  const res = await request(app()).get('/api/charts/timeline?machine_id=25&date=2026-09-24&shift_id=77');
  expect(res.status).toBe(404);
  expect(res.body.message).toBe('Shift not found');
});

test('a shift on a past date comes back whole, read for the signed-in company only', async () => {
  mockDb.queueResponse({ rows: [{ id: 25 }] }, { rows: [shift] });
  const res = await request(app()).get('/api/charts/timeline?machine_id=25&date=2026-09-24&shift_id=5');
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.data.window).toEqual({ kind: 'shift', date: '2026-09-24',
    start: Date.parse('2026-09-24T08:00:00+05:30'), end: Date.parse('2026-09-24T20:00:00+05:30') });
  expect(res.body.data.shift.name).toBe('Morning');
  expect(mockDb.calls()[1].params).toEqual([5, 4]);
  expect(mockDb.calls().every(c => !/INSERT|UPDATE|DELETE/.test(c.text))).toBe(true);
});

test('a role with neither Charts nor the machine page cannot read it', async () => {
  const user = fakeUser({ plant_id: null, user_type: 'USER', roles: ['Quality clerk'], permissions: ['page:quality:view'] });
  const res = await request(app(user, ['page:quality:view'])).get('/api/charts/timeline?machine_id=25&date=2026-09-24');
  expect(res.status).toBe(403);
  expect(mockDb.calls().some(c => /telemetry_raw|machines WHERE/.test(c.text))).toBe(false);
});

test('the machine page\'s permission is enough', async () => {
  const user = fakeUser({ plant_id: null, user_type: 'USER', roles: ['Operator'], permissions: ['page:dashboard:live:view'] });
  mockDb.queueResponse({ rows: [{ id: 25 }] }, { rows: [shift] });
  const res = await request(app(user, ['page:dashboard:live:view'])).get('/api/charts/timeline?machine_id=25&date=2026-09-24&shift_id=5');
  expect(res.status).toBe(200);
});
