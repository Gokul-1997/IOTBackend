/*
 * Unit tests for dashboard/downtime.service — Phase 2 Screen 6.
 *
 * The screen draws on two sources that answer different halves of the
 * question, and the tests are mostly about not conflating them:
 *
 *   production_hourly  measured run and idle time, from telemetry
 *   downtime_events    declared reasons, typed in by operators
 *
 * Reporting idle time as "downtime by reason" would be the tempting
 * shortcut and a lie. Idle time is measured; reasons are declared; the gap
 * between them is the number that tells a plant whether its downtime
 * reporting is worth anything.
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const svc = require('../../src/dashboard/downtime.service');

const company_id = 4;

/* getDowntime fires: measured, alarm, declared, byReason, byCategory,
   byShift, hourly, list(page + count), and the cost cells — ten queries. */
function queueAll({ measured = {}, alarm = {}, declared = {}, reasons = [], events = [], cells = [] } = {}) {
  mockDb.queueResponse(
    { rows: [{ run_seconds: '0', idle_seconds: '0', manual_seconds: '0', ...measured }] },
    { rows: [{ alarm_seconds: '0', ...alarm }] },
    { rows: [{ events: 0, downtime_seconds: '0', open_events: 0, ...declared }] },
    { rows: reasons },
    { rows: [] },
    { rows: [] },
    { rows: [] },
    { rows: events },
    { rows: [{ total: events.length }] },
    { rows: cells }
  );
}

beforeEach(() => resetDb());

describe('every query binds exactly the parameters it references', () => {
  const highest = sql => {
    const refs = [...String(sql).matchAll(/\$(\d+)/g)].map(m => Number(m[1]));
    return refs.length ? Math.max(...refs) : 0;
  };

  test.each([
    ['no filters',   {}],
    ['date range',   { from: '2026-09-01', to: '2026-09-10' }],
    ['machine',      { machine_id: 36 }],
    ['shift',        { shift_id: 1 }],
    ['operator',     { operator_id: 2 }],
    ['reason',       { reason_id: 3 }],
    ['category',     { category: 'UNPLANNED' }],
    ['search',       { search: 'breakdown' }],
    ['everything',   { from: '2026-09-01', to: '2026-09-10', machine_id: 36, shift_id: 1,
                       operator_id: 2, reason_id: 3, category: 'PLANNED', search: 'x',
                       page: 2, limit: 50 }]
  ])('%s', async (_label, filters) => {
    queueAll();
    await svc.getDowntime({ company_id, ...filters });
    for (const call of mockDb.calls()) {
      expect(call.params.length).toBe(highest(call.text));
    }
  });
});

describe('availability comes from measured telemetry, not declared reasons', () => {
  test('is run over run plus idle', async () => {
    queueAll({ measured: { run_seconds: '3600', idle_seconds: '1200' } });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.availability_pct).toBe(75);   // 3600 / 4800
  });

  test('reads from production_hourly, never from downtime_events', async () => {
    queueAll();
    await svc.getDowntime({ company_id });
    expect(mockDb.calls()[0].text).toMatch(/FROM production_hourly/);
    expect(mockDb.calls()[0].text).not.toMatch(/downtime_events/);
  });

  test('is null, not zero, when no telemetry was recorded', async () => {
    // "0% available" for a machine that reported nothing is a different
    // claim from a machine that ran badly
    queueAll({ measured: { run_seconds: '0', idle_seconds: '0' } });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.availability_pct).toBeNull();
  });

  test('is bounded by hour_start so the query cannot grow unbounded', async () => {
    queueAll();
    await svc.getDowntime({ company_id });
    expect(mockDb.calls()[0].text).toMatch(/hour_start >= \$2/);
    expect(mockDb.calls()[0].text).toMatch(/hour_start <= \$3/);
  });
});

describe('the gap between measured and declared is named', () => {
  test('unaccounted idle is idle minus what has a reason', async () => {
    queueAll({
      measured: { run_seconds: '0', idle_seconds: '10000' },
      declared: { downtime_seconds: '4000', events: 3 }
    });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.unaccounted_seconds).toBe(6000);
    expect(d.kpis.reason_coverage_pct).toBe(40);
  });

  test('never goes negative when more is declared than was measured idle', async () => {
    // overlapping or mistyped entries can exceed measured idle; a negative
    // "unaccounted" would be nonsense on the tile
    queueAll({
      measured: { run_seconds: '0', idle_seconds: '1000' },
      declared: { downtime_seconds: '5000' }
    });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.unaccounted_seconds).toBe(0);
  });

  test('coverage is null when nothing was idle at all', async () => {
    queueAll({ measured: { run_seconds: '3600', idle_seconds: '0' } });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.reason_coverage_pct).toBeNull();
  });
});

describe('event durations are clamped to the window', () => {
  test('an event spanning the boundary contributes only its overlap', async () => {
    queueAll();
    await svc.getDowntime({ company_id });

    const declared = mockDb.calls()[2].text;
    // a stoppage that began before the window would otherwise inflate
    // every day it touches
    expect(declared).toMatch(/LEAST\(COALESCE\(e\.ended_at, NOW\(\)\), \$3/);
    expect(declared).toMatch(/GREATEST\(e\.started_at, \$2/);
  });

  test('an open event counts to now', async () => {
    queueAll();
    await svc.getDowntime({ company_id });
    expect(mockDb.calls()[2].text).toMatch(/COALESCE\(e\.ended_at, NOW\(\)\)/);
  });
});

describe('the Pareto', () => {
  const rows = [
    { reason: 'Breakdown', reason_id: 1, category: 'UNPLANNED', events: 2, seconds: '6000', grand_total: '10000', cumulative: '6000' },
    { reason: 'Material',  reason_id: 2, category: 'UNPLANNED', events: 1, seconds: '3000', grand_total: '10000', cumulative: '9000' },
    { reason: 'Cleaning',  reason_id: 3, category: 'PLANNED',   events: 1, seconds: '1000', grand_total: '10000', cumulative: '10000' }
  ];

  test('carries share and a running cumulative — what makes it a Pareto', async () => {
    queueAll({ reasons: rows });
    const d = await svc.getDowntime({ company_id });

    expect(d.by_reason.map(r => r.share_pct)).toEqual([60, 30, 10]);
    expect(d.by_reason.map(r => r.cumulative_pct)).toEqual([60, 90, 100]);
  });

  test('cumulative ends at exactly 100', async () => {
    queueAll({ reasons: rows });
    const d = await svc.getDowntime({ company_id });
    expect(d.by_reason.at(-1).cumulative_pct).toBe(100);
  });

  test('top reasons is the first five of the same ordering', async () => {
    queueAll({ reasons: rows });
    const d = await svc.getDowntime({ company_id });
    expect(d.top_reasons).toEqual(d.by_reason.slice(0, 5));
  });

  test('an empty period produces no division by zero', async () => {
    queueAll({ reasons: [] });
    const d = await svc.getDowntime({ company_id });
    expect(d.by_reason).toEqual([]);
    expect(d.top_reasons).toEqual([]);
  });
});

describe('the hourly profile', () => {
  test('always has 24 slots so the axis cannot lie about which hour a bar is', async () => {
    queueAll();
    const d = await svc.getDowntime({ company_id });
    expect(d.hourly).toHaveLength(24);
    expect(d.hourly.map(h => h.hour)).toEqual([...Array(24).keys()]);
  });

  test('is grouped in the plant timezone, not UTC', async () => {
    queueAll();
    await svc.getDowntime({ company_id });
    const hourly = mockDb.calls().find(c => /EXTRACT\(HOUR FROM/.test(c.text));
    expect(hourly.text).toMatch(/Asia\/Kolkata/);
  });
});

describe('the window', () => {
  test('defaults to the last 7 days rather than all time', async () => {
    const { start, end } = svc.resolveRange({});
    const days = (new Date(end) - new Date(start)) / 86_400_000;
    expect(days).toBeGreaterThan(5.5);
    expect(days).toBeLessThan(7.5);
  });

  test.each([['nope'], ['2026-13-01'], ['01/09/2026']])('rejects %p', async (bad) => {
    await expect(svc.getDowntime({ company_id, from: bad })).rejects.toMatchObject({ status: 400 });
  });

  test('rejects a backwards range', async () => {
    await expect(svc.getDowntime({ company_id, from: '2026-09-10', to: '2026-09-01' }))
      .rejects.toMatchObject({ status: 400 });
  });
});

describe('input validation', () => {
  test.each([['machine_id'], ['shift_id'], ['operator_id'], ['reason_id']])(
    '%s must be a positive integer', async (field) => {
      await expect(svc.getDowntime({ company_id, [field]: 'abc' })).rejects.toMatchObject({ status: 400 });
      await expect(svc.getDowntime({ company_id, [field]: '-1' })).rejects.toMatchObject({ status: 400 });
    });
});

describe('the detail table', () => {
  test('orders by a total order so pages cannot repeat a row', async () => {
    queueAll();
    await svc.getDowntime({ company_id });
    const list = mockDb.calls().find(c => /LIMIT \$\d+ OFFSET/.test(c.text));
    expect(list.text).toMatch(/ORDER BY e\.started_at DESC, e\.id DESC/);
  });

  test('caps the page size', async () => {
    queueAll();
    await svc.getDowntime({ company_id, limit: 99999 });
    const list = mockDb.calls().find(c => /LIMIT \$\d+ OFFSET/.test(c.text));
    expect(list.params.at(-2)).toBeLessThanOrEqual(200);
  });

  test('search is parameterised, never interpolated', async () => {
    queueAll();
    await svc.getDowntime({ company_id, search: "'; DROP TABLE downtime_events;--" });
    const q = mockDb.calls().find(c => /ILIKE/.test(c.text));
    expect(q.text).not.toMatch(/DROP TABLE/);
  });

  test('open status is derived from ended_at, not a stored flag', async () => {
    queueAll();
    await svc.getDowntime({ company_id });
    const list = mockDb.calls().find(c => /LIMIT \$\d+ OFFSET/.test(c.text));
    // a stored status column is a second source of truth that drifts the
    // first time something closes an event without updating it
    expect(list.text).toMatch(/\(e\.ended_at IS NULL\)\s+AS is_open/);
  });
});

describe('export', () => {
  test('carries every column the report is specified to have', async () => {
    mockDb.queueResponse(
      { rows: [{ id: 1, machine_serial_no: 'VMC-01', shift_name: 'Morning',
                 started_at: '2026-09-10T02:00:00Z', ended_at: '2026-09-10T05:00:00Z',
                 duration_seconds: 10800, reason: 'Machine Breakdown', category: 'UNPLANNED',
                 sub_reason: 'Spindle bearing', operator_name: 'A. Kumar', is_open: false }] },
      { rows: [{ total: 1 }] }
    );
    const rows = await svc.getExportRows({ company_id });

    expect(Object.keys(rows[0])).toEqual([
      'Machine', 'Shift', 'Start', 'End', 'Duration',
      'Reason', 'Category', 'Sub reason', 'Operator', 'Status',
      'Hour rate (INR/h)', 'Cost (INR)'
    ]);
    expect(rows[0]['Duration']).toBe('3h 00m');
    expect(rows[0]['Status']).toBe('Closed');
  });

  test('an open event exports a blank end, not a fabricated one', async () => {
    mockDb.queueResponse(
      { rows: [{ id: 1, machine_serial_no: 'VMC-01', shift_name: 'Morning',
                 started_at: '2026-09-10T02:00:00Z', ended_at: null, duration_seconds: 1800,
                 reason: 'Quality Issue', category: 'QUALITY', sub_reason: null,
                 operator_name: null, is_open: true }] },
      { rows: [{ total: 1 }] }
    );
    const rows = await svc.getExportRows({ company_id });
    expect(rows[0]['End']).toBe('');
    expect(rows[0]['Status']).toBe('Open');
    expect(rows[0]['Operator']).toBe('Unassigned');
  });
});

/*
 * Lost time in rupees (6 Oct 2026): idle and alarm time priced at each
 * machine's hour rate (machines.hour_rate, migration 034).
 */
describe('lost time in rupees', () => {
  test('idle and alarm time are priced, and the screen is told how many machines that covers', async () => {
    queueAll({
      measured: { idle_seconds: '7200', idle_cost: 1760.4, machines: 3, priced_machines: 2 },
      alarm:    { alarm_seconds: '3600', alarm_cost: 950.6 }
    });
    const res = await svc.getDowntime({ company_id });
    expect(res.kpis.idle_cost).toBe(1760);
    expect(res.kpis.alarm_cost).toBe(951);
    expect(res.kpis.cost_machines).toEqual({ priced: 2, of: 3 });

    const [measured, alarm] = mockDb.calls();
    // each hour priced at its own machine's rate, not an average one
    expect(measured.text).toMatch(/SUM\(ph\.idle_seconds \* m\.hour_rate \/ 3600\.0\)/);
    expect(measured.text).toMatch(/LEFT JOIN machines m ON m\.id = ph\.machine_id/);
    expect(alarm.text).toMatch(/s\.seconds \* m\.hour_rate \/ 3600\.0/);
  });

  test('no machine with a rate: no rupee figure at all, not ₹0', async () => {
    queueAll({
      measured: { idle_seconds: '7200', idle_cost: null, machines: 3, priced_machines: 0 },
      alarm:    { alarm_seconds: '3600', alarm_cost: null }
    });
    const res = await svc.getDowntime({ company_id });
    expect(res.kpis.idle_cost).toBeNull();
    expect(res.kpis.alarm_cost).toBeNull();
    expect(res.kpis.cost_machines).toEqual({ priced: 0, of: 3 });
    expect(res.kpis.idle_seconds).toBe(7200);
  });
});

/*
 * Recorded downtime in rupees (8 Dec 2026). The user's example: Loading for
 * 2 hours on a machine whose hour rate is ₹200 is ₹400 lost. Each machine's
 * time is priced at its own rate, for every reason and every machine.
 */
describe('recorded downtime in rupees', () => {
  const cell = (over = {}) => ({ machine_id: 7, machine: 'VMC - 1 - F', hour_rate: '200.00', reason_id: 3, reason: 'Loading',
                                 category: 'PLANNED', events: 1, seconds: 7200, ...over });
  const pareto = (reason, reason_id, category, seconds) =>
    ({ reason, reason_id, category, events: 1, seconds: String(seconds), grand_total: String(seconds), cumulative: String(seconds) });

  test('the user\'s example: Loading for 2 hours at ₹200 an hour is ₹400', async () => {
    queueAll({ reasons: [pareto('Loading', 3, 'PLANNED', 7200)], cells: [cell()] });
    const d = await svc.getDowntime({ company_id });

    expect(d.kpis.downtime_cost).toBe(400);
    expect(d.kpis.downtime_cost_machines).toEqual({ priced: 1, of: 1 });
    expect(d.by_reason[0]).toMatchObject({ reason: 'Loading', seconds: 7200, cost: 400, unpriced_seconds: 0, machines: 1, priced_machines: 1 });
    expect(d.by_machine).toEqual([{
      machine_id: 7, machine: 'VMC - 1 - F', hour_rate: 200, events: 1, seconds: 7200, cost: 400,
      reasons: [{ reason_id: 3, reason: 'Loading', category: 'PLANNED', events: 1, seconds: 7200, cost: 400 }]
    }]);
  });

  test('each machine at its own rate, for every reason; costliest machine first', async () => {
    queueAll({
      reasons: [pareto('Loading', 3, 'PLANNED', 10800), pareto('Tool change', 4, 'CHANGEOVER', 18000)],
      cells: [
        cell(),                                                                  // VMC-1 Loading 2h × ₹200 = ₹400
        cell({ reason_id: 4, reason: 'Tool change', category: 'CHANGEOVER', seconds: 18000 }),  // VMC-1 5h × ₹200 = ₹1,000
        cell({ machine_id: 25, machine: 'HMC - 7 - F', hour_rate: '500.00', seconds: 3600 })    // HMC-7 Loading 1h × ₹500 = ₹500
      ]
    });
    const d = await svc.getDowntime({ company_id });

    expect(d.kpis.downtime_cost).toBe(1900);
    expect(d.by_reason.map(r => [r.reason, r.cost, r.machines])).toEqual([['Loading', 900, 2], ['Tool change', 1000, 1]]);
    expect(d.by_machine.map(m => [m.machine, m.hour_rate, m.seconds, m.cost])).toEqual([
      ['VMC - 1 - F', 200, 25200, 1400],
      ['HMC - 7 - F', 500, 3600, 500]
    ]);
    // a machine's reasons, costliest first
    expect(d.by_machine[0].reasons.map(r => [r.reason, r.cost])).toEqual([['Tool change', 1000], ['Loading', 400]]);
  });

  test('a machine with no hour rate is left out of the rupees — never counted as ₹0 — and the screen is told', async () => {
    queueAll({
      reasons: [pareto('Loading', 3, 'PLANNED', 9000)],
      cells: [cell(), cell({ machine_id: 30, machine: 'VMC - 9 - M', hour_rate: null, seconds: 1800 })]
    });
    const d = await svc.getDowntime({ company_id });

    expect(d.kpis.downtime_cost).toBe(400);
    expect(d.kpis.downtime_cost_machines).toEqual({ priced: 1, of: 2 });
    expect(d.kpis.downtime_unpriced_seconds).toBe(1800);
    expect(d.by_reason[0]).toMatchObject({ cost: 400, unpriced_seconds: 1800, machines: 2, priced_machines: 1 });
    // after every priced machine, with no rupee figure
    expect(d.by_machine.map(m => [m.machine, m.hour_rate, m.cost])).toEqual([['VMC - 1 - F', 200, 400], ['VMC - 9 - M', null, null]]);
    expect(d.by_machine[1].reasons[0].cost).toBeNull();
  });

  test('no machine with a rate: no rupee figure at all', async () => {
    queueAll({ reasons: [pareto('Loading', 3, 'PLANNED', 7200)], cells: [cell({ hour_rate: null })] });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.downtime_cost).toBeNull();
    expect(d.kpis.downtime_cost_machines).toEqual({ priced: 0, of: 1 });
    expect(d.by_reason[0].cost).toBeNull();
  });

  test('a rate of ₹0 that someone set is a real ₹0, unlike a missing one', async () => {
    queueAll({ reasons: [pareto('Loading', 3, 'PLANNED', 7200)], cells: [cell({ hour_rate: '0.00' })] });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.downtime_cost).toBe(0);
    expect(d.kpis.downtime_cost_machines).toEqual({ priced: 1, of: 1 });
  });

  test('totals are summed before rounding, not added up from rounded parts', async () => {
    // three stops of 1,000 s at ₹200 an hour: ₹55.56 each, ₹166.67 together
    queueAll({
      reasons: [pareto('Loading', 3, 'PLANNED', 3000)],
      cells: [cell({ seconds: 1000 }), cell({ machine_id: 8, machine: 'VMC - 2 - F', seconds: 1000 }),
              cell({ machine_id: 9, machine: 'VMC - 3 - F', seconds: 1000 })]
    });
    const d = await svc.getDowntime({ company_id });
    expect(d.kpis.downtime_cost).toBe(167);
    expect(d.by_reason[0].cost).toBe(167);
    expect(d.by_machine.map(m => m.cost)).toEqual([56, 56, 56]);
  });

  test('a reason with no name and a machine that is gone still add up', async () => {
    queueAll({
      reasons: [pareto('Unspecified', null, 'UNKNOWN', 3600)],
      cells: [cell({ machine_id: null, machine: '--', reason_id: null, reason: 'Unspecified', category: 'UNKNOWN', hour_rate: null, seconds: 3600 })]
    });
    const d = await svc.getDowntime({ company_id });
    expect(d.by_reason[0]).toMatchObject({ reason: 'Unspecified', cost: null, unpriced_seconds: 3600 });
    expect(d.by_machine[0]).toMatchObject({ machine: '--', cost: null, seconds: 3600 });
  });

  test('priced from the same clamped seconds as every other total, at each machine\'s own rate', async () => {
    queueAll();
    await svc.getDowntime({ company_id, machine_id: 7, shift_id: 2 });
    const q = mockDb.calls().at(-1);
    expect(q.text).toMatch(/FROM downtime_events e/);
    expect(q.text).toMatch(/LEAST\(COALESCE\(e\.ended_at, NOW\(\)\), \$3/);
    expect(q.text).toMatch(/GREATEST\(e\.started_at, \$2/);
    expect(q.text).toMatch(/m\.hour_rate/);
    expect(q.text).toMatch(/GROUP BY e\.machine_id, m\.machine_serial_no, m\.hour_rate, e\.downtime_reason_id/);
    // the page's filters narrow the rupees as they narrow the hours
    expect(q.text).toMatch(/e\.machine_id = \$4/);
    expect(q.text).toMatch(/e\.shift_id = \$5/);
    expect(q.params).toEqual([company_id, expect.any(String), expect.any(String), 7, 2]);
  });

  test('the tiles alone bring the rupee total but no by-machine list', async () => {
    mockDb.queueResponse(
      { rows: [{ run_seconds: '0', idle_seconds: '0', manual_seconds: '0' }] },
      { rows: [{ alarm_seconds: '0' }] },
      { rows: [{ events: 1, downtime_seconds: '7200', open_events: 0 }] },
      { rows: [cell()] }
    );
    const d = await svc.getDowntime({ company_id, part: 'kpis' });
    expect(d.kpis.downtime_cost).toBe(400);
    expect(d.by_machine).toBeUndefined();
    expect(d.by_reason).toBeUndefined();
  });

  test('the tables bring the reasons and machines with their rupees', async () => {
    mockDb.queueResponse(
      { rows: [pareto('Loading', 3, 'PLANNED', 7200)] },
      { rows: [] }, { rows: [{ total: 0 }] },
      { rows: [cell()] }
    );
    const d = await svc.getDowntime({ company_id, part: 'table' });
    expect(d.by_reason[0].cost).toBe(400);
    expect(d.by_machine[0].cost).toBe(400);
    expect(d.kpis).toBeUndefined();
  });

  test('each stop in the list carries its own cost: its duration at its machine\'s rate', async () => {
    queueAll({ events: [
      { id: 1, machine_serial_no: 'VMC - 1 - F', duration_seconds: 7200, hour_rate: '200.00', reason: 'Loading', is_open: false },
      { id: 2, machine_serial_no: 'VMC - 9 - M', duration_seconds: 1800, hour_rate: null, reason: 'Loading', is_open: false }
    ] });
    const d = await svc.getDowntime({ company_id });
    expect(d.events.data.map(e => [e.hour_rate, e.cost])).toEqual([[200, 400], [null, null]]);
  });

  test('the list can be sorted by cost, the stops with no rate last either way', async () => {
    queueAll();
    await svc.getDowntime({ company_id, sort: 'cost', dir: 'desc' });
    const list = mockDb.calls().find(c => /LIMIT \$\d+ OFFSET/.test(c.text));
    expect(list.text).toMatch(/\* m\.hour_rate\) DESC NULLS LAST, e\.started_at DESC/);
  });

  test('the export prices each stop, and leaves a machine with no rate blank', async () => {
    mockDb.queueResponse(
      { rows: [
        { id: 1, machine_serial_no: 'VMC - 1 - F', shift_name: 'Morning', started_at: '2026-12-08T03:30:00Z', ended_at: '2026-12-08T05:30:00Z',
          duration_seconds: 7200, reason: 'Loading', category: 'PLANNED', sub_reason: null, operator_name: null, is_open: false, hour_rate: '200.00' },
        { id: 2, machine_serial_no: 'VMC - 9 - M', shift_name: 'Morning', started_at: '2026-12-08T03:30:00Z', ended_at: '2026-12-08T04:00:00Z',
          duration_seconds: 1800, reason: 'Loading', category: 'PLANNED', sub_reason: null, operator_name: null, is_open: false, hour_rate: null }
      ] },
      { rows: [{ total: 2 }] }
    );
    const rows = await svc.getExportRows({ company_id });
    expect(rows.map(r => [r['Hour rate (INR/h)'], r['Cost (INR)']])).toEqual([[200, 400], ['', '']]);
  });
});
