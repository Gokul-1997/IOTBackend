/*
 * Unit tests for dashboard/periodic.service — Phase 2 Screen 4.
 *
 * Compliance is the figure this screen exists to report, so most of these
 * are about what it counts. The definition: of the occurrences whose
 * deadline has passed, the share completed by that deadline — where the
 * deadline is the due date plus the schedule's grace days.
 *
 * Two ways to get it wrong, both flattering:
 *   - counting occurrences that are not yet due as compliant, which makes
 *     a plant that has done nothing this year look perfect every January
 *   - applying grace after the fact instead of as part of the deadline
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const svc = require('../../src/dashboard/periodic.service');

const company_id = 4;

/** getPeriodic fires six queries in parallel; two of them are paginated. */
function queueDashboard(kpiRow = {}) {
  mockDb.queueResponse(
    { rows: [{ scheduled: '0', due_today: '0', due_this_week: '0', overdue: '0',
               completed: '0', judged_total: '0', on_time: '0', ...kpiRow }] },
    { rows: [] },                       // compliance trend
    { rows: [] },                       // by frequency
    { rows: [] },                       // technician workload
    { rows: [] },                       // upcoming
    { rows: [] },                       // tickets page
    { rows: [{ total: 0 }] }            // tickets count
  );
}

beforeEach(() => resetDb());

describe('compliance', () => {

  test('is the on-time share of what has actually come due', async () => {
    queueDashboard({ judged_total: '10', on_time: '7' });
    const d = await svc.getPeriodic({ company_id });

    expect(d.kpis.compliance_pct).toBe(70);
    expect(d.kpis.compliance_basis).toEqual({ on_time: 7, judged: 10 });
  });

  test('is null, not zero, when nothing has come due yet', async () => {
    // "0% compliance" on a plant with no deadlines behind it is a lie, and
    // the screen would repeat it in a KPI tile all January.
    queueDashboard({ judged_total: '0', on_time: '0', scheduled: '12' });
    const d = await svc.getPeriodic({ company_id });

    expect(d.kpis.compliance_pct).toBeNull();
    expect(d.kpis.scheduled).toBe(12);
  });

  test('counts only occurrences whose deadline has passed', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });

    const kpi = mockDb.calls()[0].text;
    expect(kpi).toMatch(/deadline < NOW\(\)/);
    // grace is part of the deadline, not an excuse applied afterwards
    expect(kpi).toMatch(/due_date \+ make_interval\(days => grace_days\)/);
  });

  test('on-time means finished by the deadline, not merely finished', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });

    expect(mockDb.calls()[0].text).toMatch(/finished_at <= deadline/);
  });

  test('only schedule-generated tickets count toward the plan', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });

    // a breakdown ticket is not periodic maintenance; counting it would
    // inflate compliance with work that was never planned
    expect(mockDb.calls()[0].text).toMatch(/t\.schedule_id IS NOT NULL/);
    expect(mockDb.calls()[0].text).toMatch(/JOIN maintenance_schedules/);
  });

  test('is rounded to one decimal, not left as a repeating fraction', async () => {
    queueDashboard({ judged_total: '3', on_time: '1' });
    const d = await svc.getPeriodic({ company_id });
    expect(d.kpis.compliance_pct).toBe(33.3);
  });
});

describe('KPI counts', () => {
  test('overdue means still open past the deadline', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });

    const kpi = mockDb.calls()[0].text;
    expect(kpi).toMatch(/overdue/);
    expect(mockDb.calls()[0].params[2]).toEqual(['OPEN', 'ASSIGNED', 'IN_PROGRESS']);
    expect(mockDb.calls()[0].params[3]).toEqual(['RESOLVED', 'CLOSED']);
  });

  test('due today is measured in the plant timezone, not UTC', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });

    // a shift starting at 06:00 IST is the previous day in UTC, so "due
    // today" computed in UTC is wrong for half the working day
    expect(mockDb.calls()[0].text).toMatch(/Asia\/Kolkata/);
  });

  test('numbers come back as numbers, not strings from the driver', async () => {
    queueDashboard({ scheduled: '5', overdue: '2', completed: '3' });
    const d = await svc.getPeriodic({ company_id });

    for (const k of ['scheduled', 'due_today', 'due_this_week', 'overdue', 'completed']) {
      expect(typeof d.kpis[k]).toBe('number');
    }
  });
});

describe('whether there is a plan at all', () => {
  test('the tiles say how many schedules the company has — whatever machine is chosen — so the page need not load the plan to know', async () => {
    queueDashboard({ plans: '0' });
    const d = await svc.getPeriodic({ company_id, machine_id: 36 });
    expect(d.kpis.plans).toBe(0);

    const sql = mockDb.calls()[0].text;
    expect(sql).toMatch(/FROM maintenance_schedules s\s+WHERE s\.company_id = \$1 AND s\.frequency IS NOT NULL\)\s+AS plans/);
  });
});

describe('the ticket table', () => {
  test('orders by a total order so pages cannot repeat a row', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });

    const list = mockDb.calls().find(c => /LIMIT \$\d+ OFFSET/.test(c.text));
    // due_date is not unique — a nightly batch raises many occurrences at
    // the same instant — so it cannot order pagination on its own
    expect(list.text).toMatch(/ORDER BY t\.due_date DESC, t\.id DESC/);
  });

  test('caps the page size a caller can ask for', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id, limit: 100000 });

    const list = mockDb.calls().find(c => /LIMIT \$\d+ OFFSET/.test(c.text));
    expect(list.params.at(-2)).toBeLessThanOrEqual(100);
  });

  test('a search term is parameterised, never interpolated', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id, search: "'; DROP TABLE machines;--" });

    const list = mockDb.calls().find(c => /ILIKE/.test(c.text));
    expect(list.text).not.toMatch(/DROP TABLE/);
    expect(list.params).toContain("%'; DROP TABLE machines;--%");
  });
});

describe('input validation', () => {
  test.each([['abc'], ['-1'], ['0'], ['1.5']])('machine_id %p is a 400, not a 500', async (bad) => {
    await expect(svc.getPeriodic({ company_id, machine_id: bad }))
      .rejects.toMatchObject({ status: 400 });
  });

  test('an absent machine filter means all machines', async () => {
    queueDashboard();
    const d = await svc.getPeriodic({ company_id });
    expect(d.filters.machine_id).toBeNull();
  });
});

describe('schedules', () => {
  const base = {
    company_id, machine_id: 5, title: 'Grease the ways',
    frequency: 'WEEKLY', next_due_at: '2026-09-15T02:00:00Z', grace_days: 2, user_id: 9
  };

  test('creates a schedule after checking the machine belongs to the company', async () => {
    mockDb.queueResponse({ rows: [{ '?column?': 1 }], rowCount: 1 }, { rows: [{ id: 1 }] });

    const saved = await svc.upsertSchedule(base);

    // without the ownership check a schedule could be hung off another
    // tenant's machine
    expect(mockDb.calls()[0].text).toMatch(/FROM machines WHERE id = ANY\(\$1::int\[\]\) AND company_id = \$2/);
    expect(mockDb.calls()[0].params).toEqual([[5], company_id]);
    expect(saved).toEqual({ id: 1 });                       // one machine: the schedule, as before
  });

  /* 3 Dec 2026, the user: "in maintenance also I need to select multiple machines". */
  test('several machines: one schedule each, in one statement, every machine checked as the company’s', async () => {
    mockDb.queueResponse({ rows: [{}, {}, {}], rowCount: 3 }, { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    const saved = await svc.upsertSchedule({ ...base, machine_id: undefined, machine_ids: [5, 7, 5, 9] });
    expect(saved).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(mockDb.calls()[0].params).toEqual([[5, 7, 9], company_id]);
    const insert = mockDb.calls()[1];
    expect(insert.text).toMatch(/FROM unnest\(\$2::int\[\]\) WITH ORDINALITY AS m\(id, n\)/);
    expect(insert.params[1]).toEqual([5, 7, 9]);
  });

  test('several machines, one not the company’s: nothing is saved', async () => {
    mockDb.queueResponse({ rows: [{}], rowCount: 1 });
    await expect(svc.upsertSchedule({ ...base, machine_ids: [5, 77] })).rejects.toMatchObject({ status: 404 });
    expect(mockDb.calls().some(c => /INSERT INTO maintenance_schedules/.test(c.text))).toBe(false);
  });

  test.each([[[]], [['x']], [[0]]])('machine_ids %p is refused before the database', async machine_ids => {
    await expect(svc.upsertSchedule({ ...base, machine_ids })).rejects.toMatchObject({ status: 400 });
    expect(mockDb.calls()).toEqual([]);
  });

  test('editing moves its next ticket, not started yet, with it; stopping removes that ticket', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 1 }, { rows: [{ id: 1, next_due_at: '2026-09-15T02:00:00Z' }] });   // machine; BEGIN eats one
    mockDb.queueResponse({ rows: [{ next_due_at: '2026-09-15T02:00:00Z' }] },
      { rows: [{ id: 1, company_id, machine_id: 5, title: 'Grease the ways', description: null, frequency: 'WEEKLY',
                 next_due_at: '2026-09-22T02:00:00Z', assigned_user_id: null }], rowCount: 1 });
    await svc.upsertSchedule({ ...base, id: 1, next_due_at: '2026-09-22T02:00:00Z' });
    const move = mockDb.calls().find(c => /UPDATE maintenance_tickets/.test(c.text));
    expect(move.text).toMatch(/due_date = \$9 AND due_date > NOW\(\)\s+AND status IN \('OPEN', 'ASSIGNED'\)/);
    expect(move.params.at(-1)).toBe('2026-09-15T02:00:00Z');                // the old date

    resetDb();
    mockDb.queueResponse({ rows: [], rowCount: 0 }, { rows: [], rowCount: 1 });   // BEGIN, the schedule stopped
    await svc.deleteSchedule({ id: 1, company_id });
    const drop = mockDb.calls().find(c => /DELETE FROM maintenance_tickets/.test(c.text));
    // only a future ticket nobody has started: one being worked, done or due is real work
    expect(drop.text).toMatch(/due_date > NOW\(\) AND status IN \('OPEN', 'ASSIGNED'\)/);
    expect(drop.params).toEqual([1, company_id]);
  });

  test('rejects a machine from another company', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 });
    await expect(svc.upsertSchedule(base)).rejects.toMatchObject({ status: 404 });
  });

  test.each([['FORTNIGHTLY'], [''], [null], ['weekly-ish']])('rejects frequency %p', async (frequency) => {
    await expect(svc.upsertSchedule({ ...base, frequency }))
      .rejects.toMatchObject({ status: 400 });
  });

  test('accepts every frequency the engine can step', async () => {
    const engine = require('../../src/maintenance/periodic-engine.service');
    // a frequency the form offers but the engine cannot step would create
    // schedules that never generate anything
    for (const f of svc.FREQUENCIES) {
      expect(engine.FREQUENCY_STEP[f]).toBeDefined();
    }
  });

  test.each([[-1], [366], [1.5], ['soon']])('rejects grace_days %p', async (grace_days) => {
    await expect(svc.upsertSchedule({ ...base, grace_days }))
      .rejects.toMatchObject({ status: 400 });
  });

  test('rejects an unparseable first due date', async () => {
    await expect(svc.upsertSchedule({ ...base, next_due_at: 'next Tuesday' }))
      .rejects.toMatchObject({ status: 400 });
  });

  test('deleting deactivates rather than removing', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 }, { rows: [], rowCount: 1 });   // BEGIN, the UPDATE

    await svc.deleteSchedule({ id: 1, company_id });

    // tickets it produced reference it, and compliance history is read
    // through that join — a hard delete would rewrite last quarter
    expect(mockDb.calls()[1].text).toMatch(/SET is_active = FALSE/);
    expect(mockDb.calls().some(c => /DELETE FROM maintenance_schedules/i.test(c.text))).toBe(false);
    expect(mockDb.calls().at(-1).text).toBe('COMMIT');
  });

  test('deleting something that is not yours is a 404', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 });
    await expect(svc.deleteSchedule({ id: 999, company_id })).rejects.toMatchObject({ status: 404 });
  });
});

describe('export', () => {
  test('is bounded, so a plant with years of history still returns', async () => {
    mockDb.queueResponse({ rows: [] }, { rows: [{ total: 0 }] });

    await svc.getExportRows({ company_id });

    const list = mockDb.calls().find(c => /LIMIT \$\d+ OFFSET/.test(c.text));
    expect(list.params.at(-2)).toBeLessThanOrEqual(100);
  });

  test('produces human column names, not database ones', async () => {
    mockDb.queueResponse(
      { rows: [{ id: 1, machine_serial_no: 'VMC-01', title: 'Grease', frequency: 'WEEKLY',
                 priority: 'LOW', status: 'OPEN', due_date: '2026-09-10T00:00:00Z',
                 completed_at: null, is_overdue: true, assigned_to_name: null }] },
      { rows: [{ total: 1 }] }
    );

    const rows = await svc.getExportRows({ company_id });

    expect(Object.keys(rows[0])).toEqual([
      'Ticket', 'Machine', 'Task', 'Frequency', 'Priority',
      'Status', 'Due date', 'Completed', 'Overdue', 'Technician'
    ]);
    expect(rows[0]['Overdue']).toBe('Yes');
    expect(rows[0]['Technician']).toBe('Unassigned');
    expect(rows[0]['Due date']).toBe('2026-09-10');
  });
});

/*
 * Parameter binding.
 *
 * The tests above assert SQL *text*, which a mocked driver will happily
 * accept however many parameters come with it. Postgres will not: a
 * statement handed more parameters than it references is rejected
 * outright, and that is how the count query — which shares its WHERE with
 * the data query but needs neither the status list nor limit/offset —
 * shipped broken past a green suite.
 *
 * Every filter combination shifts the placeholder indices, so each one is
 * its own chance to get this wrong.
 */
describe('every query binds exactly the parameters it references', () => {
  const highest = sql => {
    const found = [...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1]));
    return found.length ? Math.max(...found) : 0;
  };

  test.each([
    ['no filters',            {}],
    ['search only',           { search: 'grease' }],
    ['status only',           { status: 'OPEN' }],
    ['search and status',     { search: 'grease', status: 'OPEN' }],
    ['machine and search',    { machine_id: 5, search: 'x' }],
    ['machine, search, status', { machine_id: 5, search: 'x', status: 'CLOSED' }],
    ['due overdue',           { due: 'overdue' }],
    ['due today',             { due: 'today' }],
    ['due with search',       { search: 'grease', due: 'overdue' }],
    ['due with status',       { status: 'OPEN', due: 'today' }],
    ['every filter at once',  { machine_id: 5, search: 'x', status: 'OPEN', due: 'overdue' }]
  ])('%s', async (_label, filters) => {
    queueDashboard();
    await svc.getPeriodic({ company_id, ...filters });

    for (const call of mockDb.calls()) {
      // A statement may reference fewer placeholders than it is given only
      // if it references none at all; otherwise the counts must match.
      expect(call.params.length).toBe(highest(call.text));
    }
  });

  test('the export path too', async () => {
    mockDb.queueResponse({ rows: [] }, { rows: [{ total: 0 }] });

    await svc.getExportRows({ company_id, search: 'x', status: 'OPEN', machine_id: 5, due: 'overdue' });

    for (const call of mockDb.calls()) {
      expect(call.params.length).toBe(highest(call.text));
    }
  });
});

/*
 * The "due" filter behind the Attention Required panel.
 *
 * Overdue and due-today are properties of an open ticket's due date, not
 * statuses, so they need their own predicate. The live-status array goes
 * into the shared parameter list rather than the data query's own trailing
 * slot, because the count query reuses the same WHERE — that asymmetry is
 * exactly what broke this screen once before.
 */
describe('the due filter', () => {
  /** The WHERE clause both the data and count queries share. */
  const ticketQueries = () =>
    // Exactly the paged list and its count — the only two that share the
    // WHERE built in tickets(). The compliance trend and the "upcoming"
    // panel also read maintenance_tickets, but neither pages nor counts.
    mockDb.calls().filter(c =>
      /JOIN machines m ON m\.id = t\.machine_id/.test(c.text) &&
      (/OFFSET \$/.test(c.text) || /COUNT\(\*\)::int\s+AS total/.test(c.text)));

  /* Only the WHERE may be asserted on: the data query also SELECTs
     is_overdue, which uses the very same make_interval expression, so
     matching the whole statement cannot tell a filter from a column. */
  const whereOf = sql =>
    sql.slice(sql.indexOf('WHERE t.company_id')).split(/ORDER BY|GROUP BY/)[0].trim();

  test('overdue asks for open tickets past due date plus grace', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id, due: 'overdue' });

    const [data] = ticketQueries();
    const where = whereOf(data.text);
    expect(where).toMatch(/t\.due_date \+ make_interval\(days => COALESCE\(s\.grace_days,0\)\) < NOW\(\)/);
    expect(where).toMatch(/t\.status = ANY\(\$\d+\)/);
  });

  test('today is the calendar day in the plant timezone, not the next 24 hours', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id, due: 'today' });

    const where = whereOf(ticketQueries()[0].text);
    // a ticket due at 09:00 is still due today at 17:00
    expect(where).toMatch(/AT TIME ZONE 'Asia\/Kolkata'\)::date/);
    expect(where).not.toMatch(/< NOW\(\)/);
  });

  test('an unrecognised value filters nothing rather than silently hiding rows', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id, due: 'sometime' });

    for (const c of ticketQueries()) {
      const where = whereOf(c.text);
      expect(where).not.toMatch(/make_interval\(days => COALESCE\(s\.grace_days,0\)\) < NOW\(\)/);
      expect(where).not.toMatch(/AT TIME ZONE 'Asia\/Kolkata'\)::date\s*=/);
    }
  });

  test('omitting it filters nothing', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });

    for (const c of ticketQueries()) {
      expect(whereOf(c.text)).not.toMatch(/AT TIME ZONE 'Asia\/Kolkata'\)::date\s*=/);
    }
  });

  test('the data and count queries apply the same predicate', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id, due: 'overdue', status: 'OPEN', search: 'pump' });

    const qs = ticketQueries();
    expect(qs.length).toBeGreaterThanOrEqual(2);
    // a count that filters differently from the page it counts gives a
    // pager that walks off the end of the results
    const wheres = qs.map(c => whereOf(c.text));
    for (const w of wheres) expect(w).toBe(wheres[0]);
  });

  test('the filter is echoed back so the screen can say it is filtering', async () => {
    queueDashboard();
    const res = await svc.getPeriodic({ company_id, due: 'overdue' });
    expect(res.filters.due).toBe('overdue');
  });
});

/* 27 Nov 2026, the user: a schedule just saved showed in no list — Upcoming
   read raised tickets only, and a ticket is raised only when it comes due. */
describe('Upcoming Maintenance', () => {
  test('lists open schedule tickets and each active schedule\'s next occurrence not yet raised', async () => {
    queueDashboard();
    await svc.getPeriodic({ company_id });
    const upcoming = mockDb.calls().find(c => /next_up/.test(c.text));
    expect(upcoming).toBeDefined();
    expect(upcoming.text).toMatch(/FROM maintenance_tickets t/);
    expect(upcoming.text).toMatch(/FROM maintenance_schedules s/);
    expect(upcoming.text).toMatch(/s\.is_active = TRUE/);
    expect(upcoming.text).toMatch(/s\.next_due_at < NOW\(\) \+ INTERVAL '32 days'/);
    // an occurrence already raised is listed once, as its ticket — and one already done is not upcoming
    expect(upcoming.text).toMatch(/NOT EXISTS \(SELECT 1 FROM maintenance_tickets mt\s+WHERE mt\.schedule_id = s\.id AND mt\.due_date = s\.next_due_at\)/);
    expect(upcoming.params).toEqual([company_id, null, ['OPEN', 'ASSIGNED', 'IN_PROGRESS'], 50]);
  });
});
