/*
 * Operators: the machine each one is on now (2 Dec 2026, the user: "a new
 * column for the current machine he was assigned").
 *
 * The list gives each operator's active assignments as current_machines —
 * { id, name, from, upcoming } — the ones already started first, in machine
 * name order, one starting on a later day flagged with that day; this
 * company's machines only. The column sorts by the first machine (operators on
 * none last) and filters by machine id, or by "on none" (__blank__).
 *
 * Run against PostgreSQL with five operators (one machine, two, one from next
 * week, none, one today and one next week) and another company's machine:
 * names, order, dates, sort both ways, the filters and the totals were as
 * these tests expect. These pin the SQL without a database.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const service = require('../../src/operators/operator.service');

/* the total, then the page */
const answer = () => mockDb.queueResponse({ rows: [{ total: '0' }] }, { rows: [] });
beforeEach(() => { resetDb(); answer(); });
const again = () => { resetDb(); answer(); };
const listCall = () => mockDb.calls().find(c => /current_machines/.test(c.text));
const totalCall = () => mockDb.calls().find(c => /COUNT\(DISTINCT o\.id\)/.test(c.text));

test('each row carries its current machines, worked out for this company and its own day', async () => {
  resetDb();
  mockDb.queueResponse({ rows: [{ total: '1' }] }, { rows: [{ id: 1, current_machines: [{ id: 10, name: 'VMC - 10 - M', from: '2026-11-01', upcoming: false }] }] });
  const res = await service.list(null, {}, 4);
  expect(res.data[0].current_machines).toEqual([{ id: 10, name: 'VMC - 10 - M', from: '2026-11-01', upcoming: false }]);
  const sql = listCall().text;
  expect(sql).toMatch(/JOIN machines m ON m\.id = a\.machine_id AND m\.company_id = o\.company_id/);
  expect(sql).toMatch(/NOW\(\) AT TIME ZONE c\.timezone/);
  expect(sql).toMatch(/a\.is_active = TRUE/);
  expect(sql).toMatch(/'upcoming', a\.assigned_from > t\.today/);
  expect(listCall().params).toEqual([4]);
});

test('sorted by current machine: by name in machine order, operators on none last either way', async () => {
  await service.list(null, { sort: 'machine', dir: 'desc' }, 4);
  expect(listCall().text).toMatch(/ORDER BY \(am\.first_machine IS NULL\), CASE WHEN upper\(btrim\(coalesce\(am\.first_machine, ''\)\)\) LIKE 'VMC%'/);
  expect(listCall().text).toMatch(/am\.first_machine DESC, o\.id/);
});

test('filtered by machine ids — on the list and in the total alike', async () => {
  await service.list(null, { f_machine: '7,9' }, 4);
  for (const call of [totalCall(), listCall()]) {
    expect(call.text).toMatch(/AND EXISTS \(SELECT 1 FROM operator_machine_assignments fa\s+JOIN machines fm ON fm\.id = fa\.machine_id AND fm\.company_id = o\.company_id/);
    expect(call.text).toMatch(/fa\.machine_id = ANY\(\$2::int\[\]\)/);
    expect(call.params).toEqual([4, [7, 9]]);
  }
});

test('"on none" and a machine together: either', async () => {
  await service.list(null, { f_machine: '__blank__,7' }, 4);
  expect(listCall().text).toMatch(/AND \(EXISTS \(.+ANY\(\$2::int\[\]\)\) OR NOT EXISTS \(SELECT 1 FROM operator_machine_assignments fa/s);
  again();
  await service.list(null, { f_machine: '__blank__' }, 4);
  expect(listCall().text).toMatch(/AND NOT EXISTS \(SELECT 1 FROM operator_machine_assignments fa/);
  expect(listCall().params).toEqual([4]);
});

test.each(['abc', '0', '-1', '1.5', '7,abc', '12345678901'])('a machine filter that is not a machine id is a 400 before the database: %s', async value => {
  await expect(service.list(null, { f_machine: value }, 4)).rejects.toMatchObject({ status: 400 });
  expect(mockDb.calls()).toEqual([]);
});

test('a page or size below one is read as the first page of one row, not sent to the database', async () => {
  await service.list(null, { page: '-2', limit: '0' }, 4);
  expect(listCall().text).toMatch(/LIMIT 10 OFFSET 0/);
  again();
  await service.list(null, { page: '-2', limit: '-5' }, 4);
  expect(listCall().text).toMatch(/LIMIT 1 OFFSET 0/);
  again();
  await service.list(null, { limit: '500' }, 4);                 // the Assignment pages ask for 500
  expect(listCall().text).toMatch(/LIMIT 500 OFFSET 0/);
});
