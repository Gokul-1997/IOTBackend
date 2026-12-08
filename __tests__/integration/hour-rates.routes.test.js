/*
 * Master → Machine Hour Rates (8 Dec 2026): a page and a permission of its
 * own, apart from Energy. The user: "Energy and Machine hour rate separate
 * pages; super admin shows or hides each for a company; taking one away must
 * not affect the other."
 *
 *  GET /api/hour-rates   every active machine with its ₹ per hour
 *  PUT /api/hour-rates   { rates: [{ id, hour_rate }] }, all saved or none
 *  and the machine form, which keeps the rate only for whoever may set it.
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);

const request = require('supertest');
const { mockDb, resetDb } = require('../helpers/mockDb');
const { buildApp, fakeUser } = require('../helpers/testApp');

beforeEach(() => resetDb());

const RATES = ['page:hour-rates:view', 'page:hour-rates:edit'];
const ENERGY = ['page:analytics-energy:view', 'page:analytics-energy:settings'];
const MACHINES = ['page:machines:view', 'page:machines:create', 'page:machines:edit'];

/** The company admin of company 4, governed by what S&T granted the company. */
const admin = (over = {}) => fakeUser({ roles: ['COMPANY_ADMIN'], permissions: [], plant_id: null, ...over });

function makeApp(file, mountPath, user, grants) {
  jest.resetModules();
  jest.doMock('../../src/middleware/auth.middleware', () => (req, _res, next) => { req.user = user; next(); });
  jest.doMock('../../src/db', () => mockDb);
  require('../../src/redis').set(`company_grants:${user.company_id}`, JSON.stringify(grants), 'EX', 60);
  return buildApp({ mountPath, router: require(file) });
}
const ratesApp = (user = admin(), grants = RATES) =>
  makeApp('../../src/machines/hour-rate.routes', '/api/hour-rates', user, grants);
const machinesApp = (user = admin(), grants = [...MACHINES, ...RATES]) =>
  makeApp('../../src/machines/machine.routes', '/api/machines', user, grants);

const texts = () => mockDb.calls().map(c => c.text.trim().split(/\s+/).slice(0, 2).join(' '));

describe('GET /api/hour-rates', () => {
  test('lists the company\'s active machines in machine order, each rate a number or null', async () => {
    mockDb.queueResponse({ rows: [
      { id: 25, machine_serial_no: 'VMC-01', model: 'STM VL850', hour_rate: '200.00' },
      { id: 26, machine_serial_no: 'VMC-02', model: 'STM VL850', hour_rate: null }
    ] });
    const res = await request(ratesApp()).get('/api/hour-rates');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { id: 25, machine_serial_no: 'VMC-01', model: 'STM VL850', hour_rate: 200 },
      { id: 26, machine_serial_no: 'VMC-02', model: 'STM VL850', hour_rate: null }
    ]);
    const [list] = mockDb.calls();
    expect(list.text).toMatch(/m\.company_id = \$1 AND m\.is_active = TRUE/);
    expect(list.text).toMatch(/ORDER BY/);
    expect(list.params).toEqual([4, null]);
  });

  test('a user kept to one plant sees only that plant\'s machines', async () => {
    const user = fakeUser({ roles: ['SUPERVISOR'], permissions: ['page:hour-rates:view'], plant_id: 8 });
    await request(ratesApp(user)).get('/api/hour-rates').expect(200);
    expect(mockDb.calls()[0].params).toEqual([4, 8]);
  });

  test('a company S&T has not given Machine Hour Rates is refused, with the plan message', async () => {
    const res = await request(ratesApp(admin(), ['page:dashboard:view', ...ENERGY])).get('/api/hour-rates');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'NOT_IN_PLAN', required: 'page:hour-rates:view' });
    expect(mockDb.calls()).toEqual([]);
  });

  test('a role without the page is refused even when the company has it', async () => {
    const user = fakeUser({ roles: ['OPERATOR'], permissions: ['page:dashboard:view'] });
    const res = await request(ratesApp(user)).get('/api/hour-rates');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });
});

describe('Energy and Machine Hour Rates are given apart', () => {
  test('a company with Machine Hour Rates and no Energy still lists and saves its rates', async () => {
    const app = ratesApp(admin(), ['page:dashboard:view', ...RATES]);
    await request(app).get('/api/hour-rates').expect(200);
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 25, machine_serial_no: 'VMC-01', model: null, hour_rate: '200' }] });
    await request(app).put('/api/hour-rates').send({ rates: [{ id: 25, hour_rate: 200 }] }).expect(200);
  });

  test('a company with Energy (and its tariff page) but not Machine Hour Rates cannot open the rates', async () => {
    const app = ratesApp(admin(), ['page:dashboard:view', ...ENERGY]);
    expect((await request(app).get('/api/hour-rates')).status).toBe(403);
    expect((await request(app).put('/api/hour-rates').send({ rates: [{ id: 25, hour_rate: 200 }] })).status).toBe(403);
    expect(mockDb.calls()).toEqual([]);
  });

  test('View without Edit: the list opens, a save is refused', async () => {
    const app = ratesApp(admin(), ['page:hour-rates:view']);
    await request(app).get('/api/hour-rates').expect(200);
    const res = await request(app).put('/api/hour-rates').send({ rates: [{ id: 25, hour_rate: 200 }] });
    expect(res.status).toBe(403);
    expect(res.body.required).toBe('page:hour-rates:edit');
  });
});

describe('PUT /api/hour-rates', () => {
  test('every rate changed is saved in one transaction, cleaned the way the machine form cleans it', async () => {
    mockDb.queueResponse(
      { rows: [] },                                                              // BEGIN
      { rows: [
        { id: 25, machine_serial_no: 'VMC-01', model: 'STM VL850', hour_rate: '1200.00' },
        { id: 26, machine_serial_no: 'VMC-02', model: 'STM VL850', hour_rate: null }
      ] }
    );
    const res = await request(ratesApp()).put('/api/hour-rates')
      .send({ rates: [{ id: 25, hour_rate: ' 1,200 ' }, { id: '26', hour_rate: '' }] });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('2 hour rates saved');
    expect(res.body.data.map(r => r.hour_rate)).toEqual([1200, null]);
    expect(texts().slice(0, 3)).toEqual(['BEGIN', 'UPDATE machines', 'COMMIT']);
    const update = mockDb.calls()[1];
    expect(update.text).toMatch(/unnest\(\$1::int\[\], \$2::numeric\[\]\)/);
    expect(update.text).toMatch(/m\.company_id = \$3/);
    expect(update.params).toEqual([[25, 26], [1200, null], 4, null]);

    // who changed the rates, and to what, is in the audit log
    const audit = mockDb.calls().find(c => /INSERT INTO audit_logs/.test(c.text));
    expect(audit.params.slice(2, 4)).toEqual(['UPDATE_HOUR_RATE', 'hour_rate']);
    expect(JSON.parse(audit.params[6]).body.rates).toHaveLength(2);
  });

  test('one rate: the message says so', async () => {
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 25, machine_serial_no: 'VMC-01', model: null, hour_rate: '200' }] });
    const res = await request(ratesApp()).put('/api/hour-rates').send({ rates: [{ id: 25, hour_rate: 200 }] });
    expect(res.body.message).toBe('Hour rate saved');
  });

  test('a machine not found (removed, or another company\'s) undoes the whole save', async () => {
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 25, machine_serial_no: 'VMC-01', model: null, hour_rate: '200' }] });
    const res = await request(ratesApp()).put('/api/hour-rates')
      .send({ rates: [{ id: 25, hour_rate: 200 }, { id: 999, hour_rate: 300 }] });

    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/A machine was not found/);
    expect(texts()).toEqual(['BEGIN', 'UPDATE machines', 'ROLLBACK']);
  });

  test.each([
    ['nothing sent', {}, /Send the hour rates to save/],
    ['an empty list', { rates: [] }, /Send the hour rates to save/],
    ['not a list', { rates: { id: 25 } }, /Send the hour rates to save/],
    ['a row that is not a machine', { rates: [null] }, /Row 1: a machine and its rate are needed/],
    ['no machine id', { rates: [{ hour_rate: 200 }] }, /Row 1: the machine is not valid/],
    ['a bad machine id', { rates: [{ id: 25, hour_rate: 1 }, { id: 'x', hour_rate: 200 }] }, /Row 2: the machine is not valid/],
    ['a machine listed twice', { rates: [{ id: 25, hour_rate: 1 }, { id: 25, hour_rate: 2 }] }, /listed twice/],
    ['a negative rate', { rates: [{ id: 25, hour_rate: -5 }] }, /from 0 to 10,00,000/],
    ['a rate that is not a number', { rates: [{ id: 25, hour_rate: '12x' }] }, /from 0 to 10,00,000/]
  ])('%s: 400 with a message the page can show, and nothing written', async (_name, body, message) => {
    const res = await request(ratesApp()).put('/api/hour-rates').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(mockDb.calls()).toEqual([]);
  });

  test('more machines than any company has is refused as one save', async () => {
    const rates = Array.from({ length: 2001 }, (_, k) => ({ id: k + 1, hour_rate: 100 }));
    const res = await request(ratesApp()).put('/api/hour-rates').send({ rates });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/At most 2000 machines/);
  });
});

describe('the machine form keeps the rate only for whoever may set it', () => {
  const MACHINE = { id: 25, machine_serial_no: 'VMC-01', model: 'STM VL850', hour_rate: '200.00' };
  const update = () => mockDb.calls().find(c => /^\s*UPDATE machines SET/.test(c.text));

  test('with Machine Hour Rates → Edit the rate is saved with the rest', async () => {
    mockDb.queueResponse({ rows: [MACHINE], rowCount: 1 });
    await request(machinesApp()).put('/api/machines/25').send({ model: 'STM VL850', hour_rate: 200 }).expect(200);
    expect(update().text).toMatch(/model = \$1, hour_rate = \$2/);
    expect(update().params.slice(0, 2)).toEqual(['STM VL850', 200]);
  });

  test('without it, a form that still sends the rate saves the rest and leaves the rate as it was', async () => {
    mockDb.queueResponse({ rows: [MACHINE], rowCount: 1 });
    await request(machinesApp(admin(), [...MACHINES, 'page:hour-rates:view']))
      .put('/api/machines/25').send({ model: 'STM VL850', hour_rate: null }).expect(200);
    expect(update().text).not.toMatch(/hour_rate/);
    expect(update().params[0]).toBe('STM VL850');
  });

  test('without it, a change of the rate alone is refused, not silently dropped', async () => {
    const res = await request(machinesApp(admin(), MACHINES)).put('/api/machines/25').send({ hour_rate: 500 });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'PERMISSION_DENIED', required: 'page:hour-rates:edit' });
    expect(res.body.message).toMatch(/Master → Machine Hour Rates/);
    expect(update()).toBeUndefined();
  });

  test('a role with Machines → Edit but not the rates keeps the rate out too', async () => {
    const user = fakeUser({ roles: ['SUPERVISOR'], permissions: ['page:machines:edit', 'page:hour-rates:view'] });
    mockDb.queueResponse({ rows: [MACHINE], rowCount: 1 });
    await request(machinesApp(user)).put('/api/machines/25').send({ model: 'X', hour_rate: 900 }).expect(200);
    expect(update().text).not.toMatch(/hour_rate/);
  });

  test('a form with no rate in it is not checked at all', async () => {
    mockDb.queueResponse({ rows: [MACHINE], rowCount: 1 });
    await request(machinesApp(admin(), MACHINES)).put('/api/machines/25').send({ model: 'X' }).expect(200);
    expect(update().params[0]).toBe('X');
  });
});
