/*
 * HTTP-level integration tests for /api/quality
 *
 * Exercises the full middleware stack:
 *   auth middleware → validate middleware → controller → service → DB
 *
 * Covers:
 *  GET /api/quality
 *    TC-QR-01  400 when machine_id missing
 *    TC-QR-02  400 when shift_id missing
 *    TC-QR-03  400 when date missing
 *    TC-QR-04  401 when no auth token
 *    TC-QR-05  200 with correct production payload
 *    TC-QR-06  accepted decreases when reject_qty is set
 *    TC-QR-07  accepted is never negative
 *    TC-QR-08  returns hourly array
 *
 *  POST /api/quality/entry
 *    TC-QE-01  400 when machine_id missing
 *    TC-QE-02  400 when shift_id missing
 *    TC-QE-03  400 when date missing
 *    TC-QE-04  422 when reject+rework > produced
 *    TC-QE-05  200 with action:created on first entry
 *    TC-QE-06  200 with action:updated on subsequent entry
 *    TC-QE-07  reject_qty defaults to 0 when not sent
 *    TC-QE-08  rework_qty defaults to 0 when not sent
 *    TC-QE-09  401 when no auth token
 *    TC-QE-10  negative reject_qty rejected by validate middleware
 *    TC-QE-13  403 when the company has not been granted quality edit
 *    reason lines (8 Dec 2026): each reason with its own quantity
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);

const request    = require('supertest');
const { mockDb, resetDb } = require('../helpers/mockDb');
const { buildApp, fakeUser } = require('../helpers/testApp');

/** What the shift made — the Shift Timeline's split, tested on its own: `total` parts, none on a job. */
const shiftParts = jest.fn();
const made = (total = 10) => shiftParts.mockResolvedValue({ started: true, live: false, total, without_job: total, jobs: [] });

beforeEach(() => { resetDb(); shiftParts.mockReset(); made(); });

// ─── helpers ────────────────────────────────────────────────────────────────

/**
 * POST /entry also checks page:quality:edit against the company's grants,
 * read from the Redis cache (the in-memory stand-in from
 * __tests__/setup/isolate.js). Seeding it here keeps the queued DB rows for
 * the handler. These tests used to pass only when the production Redis
 * happened to hold company 4's real grants.
 */
function makeApp(user = fakeUser(), grants = ['page:quality', 'page:quality:view', 'page:quality:edit']) {
  jest.resetModules();
  jest.doMock('../../src/middleware/auth.middleware', () =>
    (req, _res, next) => { req.user = user; next(); });
  jest.doMock('../../src/db', () => mockDb);
  jest.doMock('../../src/dashboard/timeline.service', () => ({ shiftParts }));
  const router = require('../../src/quality/quality.routes');
  require('../../src/redis').set(`company_grants:${user.company_id}`, JSON.stringify(grants), 'EX', 60);
  return buildApp({ mountPath: '/api/quality', router });
}

/** App with NO auth — auth middleware rejects immediately */
function makeUnauthApp() {
  jest.resetModules();
  jest.doMock('../../src/middleware/auth.middleware', () =>
    (_req, res) => res.status(401).json({ success: false, message: 'Unauthorized' }));
  jest.doMock('../../src/db', () => mockDb);
  const router = require('../../src/quality/quality.routes');
  return buildApp({ mountPath: '/api/quality', router });
}

const MACHINE_ROW = {
  id: 23, machine_serial_no: 'M-001', image_url: '/img/m.png',
  operator_name: 'Ravi', component_id: 'C-99', part_name: 'Shaft',
  operation_number: 'OP-01', target_qty: '100',
  cycle_time_seconds: '60', multiplication_factor: '1'
};

const SHIFT_ROW = { start_time: '08:00', end_time: '16:00', break_minutes: '30' };

function queueDashboard({ produced = 10, runSec = 1800, reject = 0, rework = 0 } = {}) {
  mockDb.queueResponse(
    { rows: [MACHINE_ROW] },
    { rows: [SHIFT_ROW] },
    { rows: [{ hour_start: '2026-05-06T02:30:00Z', produced_qty: produced, run_seconds: runSec, idle_seconds: 0, cycle_time_seconds: 60, planned_seconds: 3600 }] },
    { rows: [{ id: 1, reject_qty: reject, rework_qty: rework }] },
    { rows: [] }                                               // reasons used lately
  );
}

/** What the shift made, then BEGIN, the machine lock and the lines saved
 *  before; the writes and COMMIT are answered by the empty queue. */
function queueUpsert({ produced = 10, existingId = null } = {}) {
  made(produced);
  mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }], rowCount: 1 }); // BEGIN + authorized machine lock
  mockDb.queueResponse(existingId ? { rows: [{ id: existingId, reject_qty: 1, rework_qty: 0 }] } : { rows: [] });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/quality
// ─────────────────────────────────────────────────────────────────────────────

describe('GET /api/quality', () => {

  test('TC-QR-01 400 when machine_id missing', async () => {
    const res = await request(makeApp())
      .get('/api/quality?shift_id=5&date=2026-05-06');
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  test('TC-QR-02 400 when shift_id missing', async () => {
    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&date=2026-05-06');
    expect(res.status).toBe(400);
  });

  test('TC-QR-03 400 when date missing', async () => {
    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&shift_id=5');
    expect(res.status).toBe(400);
  });

  test('TC-QR-04 401 when no auth token', async () => {
    const res = await request(makeUnauthApp())
      .get('/api/quality?machine_id=23&shift_id=5&date=2026-05-06');
    expect(res.status).toBe(401);
  });

  test('TC-QR-05 200 with correct production payload', async () => {
    queueDashboard({ produced: 10, reject: 2, rework: 1 });

    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&shift_id=5&date=2026-05-06');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.production).toMatchObject({
      produced: 10,
      reject:   2,
      rework:   1,
      accepted: 7
    });
  });

  test('TC-QR-06 accepted decreases when reject_qty is set', async () => {
    queueDashboard({ produced: 20, reject: 5, rework: 0 });

    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&shift_id=5&date=2026-05-06');

    expect(res.status).toBe(200);
    expect(res.body.data.production.accepted).toBe(15);  // 20 - 5
  });

  test('TC-QR-07 accepted is never negative', async () => {
    queueDashboard({ produced: 5, reject: 8, rework: 0 });

    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&shift_id=5&date=2026-05-06');

    expect(res.status).toBe(200);
    expect(res.body.data.production.accepted).toBe(0);
  });

  test('TC-QR-08 returns hourly array', async () => {
    queueDashboard({ produced: 10 });

    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&shift_id=5&date=2026-05-06');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data.hourly)).toBe(true);
  });

  test('TC-QR-09 quality_percent = 100 when no rejects', async () => {
    queueDashboard({ produced: 10, reject: 0, rework: 0 });

    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&shift_id=5&date=2026-05-06');

    expect(res.status).toBe(200);
    expect(res.body.data.production.quality_percent).toBe(100);
  });

  test('TC-QR-10 OEE fields present in response', async () => {
    queueDashboard({ produced: 10, runSec: 1800 });

    const res = await request(makeApp())
      .get('/api/quality?machine_id=23&shift_id=5&date=2026-05-06');

    expect(res.body.data.oee).toHaveProperty('oee');
    expect(res.body.data.oee).toHaveProperty('availability');
    expect(res.body.data.oee).toHaveProperty('performance');
    expect(res.body.data.oee).toHaveProperty('quality');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/quality/entry
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/quality/entry', () => {

  const VALID_BODY = {
    machine_id: 23, shift_id: 5, date: '2026-05-06',
    reject_qty: 2, rework_qty: 0
  };

  test('TC-QE-01 400 when machine_id missing', async () => {
    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ shift_id: 5, date: '2026-05-06', reject_qty: 2 });
    expect(res.status).toBe(400);
  });

  test('TC-QE-02 400 when shift_id missing', async () => {
    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ machine_id: 23, date: '2026-05-06', reject_qty: 2 });
    expect(res.status).toBe(400);
  });

  test('TC-QE-03 400 when date missing', async () => {
    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ machine_id: 23, shift_id: 5, reject_qty: 2 });
    expect(res.status).toBe(400);
  });

  test('TC-QE-04 422 when reject+rework > produced', async () => {
    made(5);
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }], rowCount: 1 });

    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ ...VALID_BODY, reject_qty: 4, rework_qty: 3 }); // 7 > 5

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ success: false, code: 'QUALITY_OVER_MADE',
      message: 'Rejected (4) and rework (3) parts together are 7, but only 5 parts were made in this shift.',
      limit: { scope: 'shift', limit: 5, entered: 7 } });
  });

  test('TC-QE-05 200 with action:created on first entry', async () => {
    queueUpsert({ produced: 10, existingId: null });

    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send(VALID_BODY);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.action).toBe('created');
  });

  test('TC-QE-06 200 with action:updated on subsequent entry', async () => {
    queueUpsert({ produced: 10, existingId: 77 });

    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send(VALID_BODY);

    expect(res.status).toBe(200);
    expect(res.body.action).toBe('updated');
  });

  test('TC-QE-07 reject_qty defaults to 0 when not sent', async () => {
    queueUpsert({ produced: 10, existingId: null });

    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ machine_id: 23, shift_id: 5, date: '2026-05-06', rework_qty: 1 });

    expect(res.status).toBe(200);
    // reject_qty defaults to 0 — only the rework line is saved
    const calls = mockDb.calls();
    const insertCall = calls.find(c => c.text.includes('INSERT INTO quality_entries'));
    expect(insertCall).toBeDefined();
    expect(insertCall.params.slice(4, 6)).toEqual([[0], [1]]);
  });

  test('TC-QE-08 rework_qty defaults to 0 when not sent', async () => {
    queueUpsert({ produced: 10, existingId: null });

    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ machine_id: 23, shift_id: 5, date: '2026-05-06', reject_qty: 1 });

    expect(res.status).toBe(200);
    const calls = mockDb.calls();
    const insertCall = calls.find(c => c.text.includes('INSERT INTO quality_entries'));
    expect(insertCall).toBeDefined();
    expect(insertCall.params.slice(4, 6)).toEqual([[1], [0]]);
  });

  test('TC-QE-09 401 when no auth token', async () => {
    const res = await request(makeUnauthApp())
      .post('/api/quality/entry')
      .send(VALID_BODY);
    expect(res.status).toBe(401);
  });

  test('TC-QE-10 400 when reject_qty is negative (validate middleware)', async () => {
    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ ...VALID_BODY, reject_qty: -1 });
    expect(res.status).toBe(400);
  });

  test('TC-QE-11 both reject_qty and rework_qty = 0 is valid (clear/reset)', async () => {
    queueUpsert({ produced: 10, existingId: 88 });

    const res = await request(makeApp())
      .post('/api/quality/entry')
      .send({ ...VALID_BODY, reject_qty: 0, rework_qty: 0 });

    expect(res.status).toBe(200);
    expect(res.body.action).toBe('updated');
  });

  test('TC-QE-12 shift_date stored in DB (not relying on created_at)', async () => {
    queueUpsert({ produced: 10, existingId: null });

    await request(makeApp())
      .post('/api/quality/entry')
      .send(VALID_BODY);

    const calls = mockDb.calls();
    const insertCall = calls.find(c => c.text.includes('INSERT INTO quality_entries'));
    expect(insertCall.params).toContain('2026-05-06');
    expect(insertCall.text).toMatch(/shift_date/);
  });

  test('TC-QE-13 403 when the company has not been granted quality edit', async () => {
    const res = await request(makeApp(fakeUser(), ['page:quality', 'page:quality:view']))
      .post('/api/quality/entry')
      .send(VALID_BODY);

    expect(res.status).toBe(403);
    expect(mockDb.calls().some(c => /quality_entries/.test(c.text))).toBe(false);
  });

  test('reason lines, each with its own quantity, replace the rows saved before', async () => {
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }] },
      { rows: [{ id: 1, reject_qty: 4, rework_qty: 0 }, { id: 2, reject_qty: 1, rework_qty: 0 }] });
    const res = await request(makeApp()).post('/api/quality/entry').send({
      machine_id: 23, shift_id: 5, date: '2026-05-06',
      lines: [{ kind: 'REJECT', qty: 2, reason: 'Hole oversize' }, { kind: 'REJECT', qty: 1, reason: 'Not fit' }, { kind: 'REWORK', qty: 1, reason: 'Burr' }]
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, action: 'updated', reject: 3, rework: 1, lines: 3 });
    expect(mockDb.calls().find(c => /DELETE FROM quality_entries/.test(c.text)).params).toEqual([[1, 2]]);
    const insert = mockDb.calls().find(c => /INSERT INTO quality_entries/.test(c.text));
    expect(insert.params.slice(4, 8))
      .toEqual([[2, 1, 0], [0, 0, 1], ['Hole oversize', 'Not fit', null], [null, null, 'Burr']]);
    // no component sent: none saved
    expect(insert.params.slice(8)).toEqual([[null, null, null], [null, null, null]]);
    expect(mockDb.calls().at(-1).text).toBe('COMMIT');
  });

  test('the Rework dialog saves only rework lines, for the component chosen', async () => {
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }] },
      { rows: [{ id: 1, reject_qty: 4, rework_qty: 0 }, { id: 2, reject_qty: 0, rework_qty: 1 }] },
      { rows: [{ id: 31, part_name: 'Gear housing', part_number: '45-221', operation_number: '20', ran: true }] });
    const res = await request(makeApp()).post('/api/quality/entry').send({
      machine_id: 23, shift_id: 5, date: '2026-05-06', kind: 'REWORK',
      lines: [{ kind: 'REJECT', qty: 4, reason: null }, { kind: 'REWORK', qty: 2, reason: 'Burr', component_id: 31 }]
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, action: 'updated', reject: 4, rework: 2, lines: 1 });
    expect(mockDb.calls().find(c => /DELETE FROM quality_entries/.test(c.text)).params).toEqual([[2]]);
    const insert = mockDb.calls().find(c => /INSERT INTO quality_entries/.test(c.text));
    expect(insert.params.slice(4)).toEqual([[0], [2], [null], ['Burr'], [31], ['Gear housing']]);
  });

  test.each([
    [{ lines: 'two rejects' }, /must be an array/],
    [{ lines: [{ kind: 'REJECT', qty: 0 }] }, /1 or more/]
  ])('bad reason lines are a 400 with the reason: %j', async (extra, message) => {
    const res = await request(makeApp()).post('/api/quality/entry').send({ machine_id: 23, shift_id: 5, date: '2026-05-06', ...extra });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(message);
    expect(mockDb.connect).not.toHaveBeenCalled();
  });

  test('a line without its reason is a 400 that names the line', async () => {
    const res = await request(makeApp()).post('/api/quality/entry').send({ machine_id: 23, shift_id: 5, date: '2026-05-06',
      kind: 'REJECT', lines: [{ kind: 'REJECT', qty: 1, reason: 'Hole oversize' }, { kind: 'REJECT', qty: 1, reason: '' }] });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Rejected line 2: enter the reason for these parts.');
    expect(mockDb.connect).not.toHaveBeenCalled();
  });

  test('a save over lines someone else changed is a 409 with its code', async () => {
    made(10);
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }] }, { rows: [{ id: 1, reject_qty: 4, rework_qty: 0 }] });
    const res = await request(makeApp()).post('/api/quality/entry').send({ machine_id: 23, shift_id: 5, date: '2026-05-06',
      kind: 'REJECT', version: '0123456789abcdef', lines: [{ kind: 'REJECT', qty: 1, reason: 'Hole oversize' }] });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'QUALITY_CHANGED' });
    expect(mockDb.calls().some(c => /INSERT INTO quality_entries|DELETE FROM quality_entries/.test(c.text))).toBe(false);
  });

  test('the parts made could not be read: 503, and nothing is opened', async () => {
    shiftParts.mockRejectedValue(new Error('statement timeout'));
    const res = await request(makeApp()).post('/api/quality/entry').send({ machine_id: 23, shift_id: 5, date: '2026-05-06',
      kind: 'REJECT', lines: [{ kind: 'REJECT', qty: 1, reason: 'Hole oversize' }] });
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/could not be checked just now/);
    expect(mockDb.connect).not.toHaveBeenCalled();
  });

  test('an impossible calendar date is a 400 before opening a transaction', async () => {
    const res=await request(makeApp()).post('/api/quality/entry').send({...VALID_BODY,date:'2026-02-31'});
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/calendar date/i);
    expect(mockDb.connect).not.toHaveBeenCalled();
  });
});
