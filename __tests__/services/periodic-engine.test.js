/*
 * Unit tests for maintenance/periodic-engine.service — the loop that turns
 * a recurring schedule into dated tickets.
 *
 * Three properties carry this screen, and all fail silently if wrong:
 *
 *  - Idempotence. The cron fires every 15 minutes, a user can trigger a
 *    run by hand, and pm2 runs several API instances, so the same tick
 *    genuinely happens twice at once. Every occurrence gets one ticket,
 *    never a second — whatever became of the first.
 *
 *  - Catch-up. A schedule that came due three times while nobody was
 *    looking must produce the occurrences it missed, not jump to next
 *    week. Maintenance that was never done is exactly what the compliance
 *    figure exists to show, so a skipped occurrence flatters the number.
 *
 *  - The next ticket is ready (3 Dec 2026, the user: "I created three
 *    tickets but they are not shown in Schedule Tickets"). A schedule's next
 *    occurrence has its ticket from the moment the schedule is saved, and
 *    when that one is done the one after it is raised.
 *
 * The database here is a small in-memory stand-in that answers the engine's
 * statements by what they ask (tickets per schedule and date, intervals),
 * so the tests describe behaviour, not the order of queries.
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const engine = require('../../src/maintenance/periodic-engine.service');

const company_id = 4;
const DAY = 86400e3;
const at = days => new Date(Date.now() + days * DAY);

/** A schedule row as the engine's SELECT returns it. */
const schedule = (over = {}) => ({
  id: 1, machine_id: 5, title: 'Grease the ways', description: null,
  frequency: 'WEEKLY', next_due_at: at(-1).toISOString(),
  assigned_user_id: null, grace_days: 0, maintenance_type: 'PREVENTIVE',
  ...over
});

const STEP_DAYS = { '1 day': 1, '1 week': 7 };
function addInterval(from, step) {
  const d = new Date(from);
  if (STEP_DAYS[step]) return new Date(d.getTime() + STEP_DAYS[step] * DAY);
  const months = { '1 month': 1, '3 months': 3, '6 months': 6, '1 year': 12 }[step];
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/**
 * The stand-in: `schedules` are what the SELECT returns; `tickets` holds
 * { id, schedule_id, due, status }, seeded with what already exists.
 */
function database({ schedules = [schedule()], tickets = [], fail = null } = {}) {
  const state = { tickets: tickets.map((t, i) => ({ id: 900 + i, ...t })), advanced: {}, history: [], sent: [] };
  let nextId = 1;
  const sameTime = (a, b) => new Date(a).getTime() === new Date(b).getTime();
  mockDb.query.mockImplementation(async (sql, params = []) => {
    state.sent.push({ text: sql, params });
    if (fail && fail.test(sql)) throw new Error('deadlock detected');
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql.trim())) return { rows: [], rowCount: 0 };
    if (/FROM maintenance_schedules s/.test(sql)) return { rows: schedules, rowCount: schedules.length };
    if (/INSERT INTO maintenance_tickets/.test(sql)) {
      const [, machine, scheduleId, title, , priority, status, due, assignee] = params;
      if (state.tickets.some(t => t.schedule_id === scheduleId && sameTime(t.due, due))) return { rows: [], rowCount: 0 };
      const row = { id: nextId++, schedule_id: scheduleId, machine, title, priority, status, due: new Date(due), assignee };
      state.tickets.push(row);
      return { rows: [{ id: row.id, status }], rowCount: 1 };
    }
    if (/bool_or\(status = ANY\(\$3\)\) AS live/.test(sql)) {
      const [scheduleId, due, live] = params;
      const mine = state.tickets.filter(t => t.schedule_id === scheduleId && sameTime(t.due, due));
      return { rows: [{ live: mine.length ? mine.some(t => live.includes(t.status)) : null }] };
    }
    if (/::interval\) AS next/.test(sql)) return { rows: [{ next: addInterval(params[0], params[1]) }] };
    if (/UPDATE maintenance_schedules/.test(sql)) { state.advanced[params[0]] = new Date(params[1]); return { rows: [], rowCount: 1 }; }
    if (/INSERT INTO ticket_status_history/.test(sql)) { state.history.push(...params[0]); return { rows: [], rowCount: params[0].length }; }
    return { rows: [], rowCount: 0 };
  });
  return state;
}
const dueDays = state => state.tickets.filter(t => t.id < 900).map(t => Math.round((t.due - Date.now()) / DAY));

const queued = mockDb.query.getMockImplementation();
beforeEach(() => resetDb());
afterEach(() => mockDb.query.mockImplementation(queued));     // the queue-answering mock for the tests that use it

describe('evaluateCompany', () => {
  test('a schedule just saved: its first occurrence gets its ticket at once, though it is days away', async () => {
    const state = database({ schedules: [schedule({ next_due_at: at(2).toISOString() })] });
    const res = await engine.evaluateCompany(company_id, { createdBy: 9, scheduleId: 1 });
    expect(res).toEqual({ created: 1, advanced: 1 });
    expect(dueDays(state)).toEqual([2]);
    expect(Math.round((state.advanced[1] - Date.now()) / DAY)).toBe(2);          // still the next occurrence
    expect(state.history).toHaveLength(1);
    expect(state.sent.at(-1).text).toBe('COMMIT');
  });

  test('come due: that occurrence is raised (or kept) and the next one is made ready', async () => {
    const state = database();                                                  // due yesterday, weekly
    const res = await engine.evaluateCompany(company_id);
    expect(res.created).toBe(2);
    expect(dueDays(state)).toEqual([-1, 6]);
    expect(Math.round((state.advanced[1] - Date.now()) / DAY)).toBe(6);
  });

  test('catches up every occurrence that was missed, then readies the next', async () => {
    const state = database({ schedules: [schedule({ next_due_at: at(-15).toISOString() })] });
    const res = await engine.evaluateCompany(company_id);
    expect(dueDays(state)).toEqual([-15, -8, -1, 6]);
    expect(res.created).toBe(4);
  });

  test('every occurrence gets one ticket — not a second one, even after the first was done', async () => {
    const due = at(-1);
    const state = database({ tickets: [{ schedule_id: 1, due, status: 'RESOLVED' }, { schedule_id: 1, due: addInterval(due, '1 week'), status: 'OPEN' }] });
    const res = await engine.evaluateCompany(company_id);
    expect(res.created).toBe(0);
    expect(state.tickets).toHaveLength(2);
    const insert = state.sent.find(c => /INSERT INTO maintenance_tickets/.test(c.text));
    expect(insert.text).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM maintenance_tickets mt\s+WHERE mt\.schedule_id = \$3\s+AND mt\.due_date\s+= \$8\s*\)/);
  });

  test('the next ticket done early: the one after it is raised straight away', async () => {
    const next = at(3);
    const state = database({ schedules: [schedule({ next_due_at: next.toISOString() })],
                             tickets: [{ schedule_id: 1, due: next, status: 'CLOSED' }] });
    const res = await engine.evaluateCompany(company_id, { scheduleId: 1 });
    expect(res.created).toBe(1);
    expect(dueDays(state)).toEqual([10]);
    expect(Math.round((state.advanced[1] - Date.now()) / DAY)).toBe(10);
  });

  test('a ready ticket still being worked stops the walk: nothing more is raised', async () => {
    const next = at(3);
    const state = database({ schedules: [schedule({ next_due_at: next.toISOString() })],
                             tickets: [{ schedule_id: 1, due: next, status: 'IN_PROGRESS' }] });
    expect((await engine.evaluateCompany(company_id)).created).toBe(0);
    expect(state.tickets).toHaveLength(1);
  });

  test('a long-abandoned schedule cannot flood the board in one pass', async () => {
    const state = database({ schedules: [schedule({ frequency: 'DAILY', next_due_at: at(-400).toISOString() })] });
    const res = await engine.evaluateCompany(company_id);
    // the backlog still clears — the next tick takes the next batch — but one run cannot raise a year at once
    expect(res.created).toBe(engine.MAX_CATCHUP_PER_PASS);
    expect(state.advanced[1] < new Date()).toBe(true);
  });

  test('intervals are computed by Postgres, not by JavaScript dates', async () => {
    const state = database({ schedules: [schedule({ frequency: 'MONTHLY' })] });
    await engine.evaluateCompany(company_id);
    const step = state.sent.find(c => /::interval/.test(c.text));
    // setMonth() would drift one month after 31 January onto 3 March and keep the schedule there
    expect(step.params[1]).toBe('1 month');
  });

  test.each([
    ['DAILY', '1 day'], ['WEEKLY', '1 week'], ['MONTHLY', '1 month'],
    ['QUARTERLY', '3 months'], ['HALF_YEARLY', '6 months'], ['YEARLY', '1 year']
  ])('%s steps by %s', (frequency, expected) => {
    expect(engine.FREQUENCY_STEP[frequency]).toBe(expected);
  });

  test('an unknown frequency is skipped rather than guessed at', async () => {
    const state = database({ schedules: [schedule({ frequency: 'FORTNIGHTLY' })] });
    const res = await engine.evaluateCompany(company_id);
    expect(res).toEqual({ created: 0, advanced: 0 });
    expect(state.sent.some(c => /INSERT INTO maintenance_tickets/i.test(c.text))).toBe(false);
  });

  test('a schedule with a technician is raised already assigned, at the priority of its frequency', async () => {
    const state = database({ schedules: [schedule({ assigned_user_id: 42, frequency: 'YEARLY', next_due_at: at(30).toISOString() })] });
    await engine.evaluateCompany(company_id);
    expect(state.tickets[0]).toMatchObject({ status: 'ASSIGNED', assignee: 42, priority: 'HIGH' });
  });

  test('the schedules with work to do are taken under a lock, for this company — and only the one saved when named', async () => {
    let state = database({ schedules: [] });
    await engine.evaluateCompany(company_id, { scheduleId: 11 });
    const select = state.sent.find(c => /FROM maintenance_schedules s/.test(c.text));
    // two instances reading the same rows would both advance one and skip an occurrence
    expect(select.text).toMatch(/FOR UPDATE OF s SKIP LOCKED/);
    expect(select.text).toMatch(/s\.company_id = \$1/);
    expect(select.text).toMatch(/\(\$2::int IS NULL OR s\.id = \$2\)/);
    // due, or the next occurrence has no ticket being worked
    expect(select.text).toMatch(/s\.next_due_at <= NOW\(\)\s+OR NOT EXISTS \(SELECT 1 FROM maintenance_tickets mt/);
    expect(select.params).toEqual([company_id, 11, ['OPEN', 'ASSIGNED', 'IN_PROGRESS']]);

    state = database({ schedules: [] });
    await engine.evaluateCompany(company_id);
    expect(state.sent.find(c => /FROM maintenance_schedules s/.test(c.text)).params).toEqual([company_id, null, ['OPEN', 'ASSIGNED', 'IN_PROGRESS']]);
  });

  test('rolls back if a write fails, leaving no half-generated cycle', async () => {
    const state = database({ fail: /INSERT INTO maintenance_tickets/ });
    await expect(engine.evaluateCompany(company_id)).rejects.toThrow('deadlock detected');
    expect(state.sent.at(-1).text).toBe('ROLLBACK');
  });
});

describe('evaluateAll', () => {

  test('runs every company that has an active recurring schedule', async () => {
    mockDb.queueResponse({ rows: [{ company_id: 4 }, { company_id: 5 }] });
    for (let i = 0; i < 2; i++) {
      mockDb.queueResponse({ rows: [], rowCount: 0 }, { rows: [] }, { rows: [], rowCount: 0 });
    }

    const res = await engine.evaluateAll();

    expect(res.companies).toBe(2);
    expect(res.failed).toEqual([]);
  });

  test('one company failing does not stop the others', async () => {
    mockDb.queueResponse({ rows: [{ company_id: 4 }, { company_id: 5 }] });
    mockDb.queueResponse({ rows: [], rowCount: 0 }, new Error('company 4 is broken'), { rows: [], rowCount: 0 });
    mockDb.queueResponse({ rows: [], rowCount: 0 }, { rows: [] }, { rows: [], rowCount: 0 });

    const res = await engine.evaluateAll();

    // a bad schedule on one tenant must not stall maintenance for all
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].company_id).toBe(4);
    expect(res.companies).toBe(2);
  });
});
