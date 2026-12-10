/*
 * The machine page's shift timeline: the current shift as Running / Idle /
 * Alarm / Off periods with its breaks marked. The periods must cover the
 * shift so far exactly — no gaps, no overlaps — or the bar and its totals
 * would disagree with each other.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const tl = require('../../src/dashboard/timeline.service');
const { buildSegments, shiftWindow } = tl._internal;

const T = (hhmm, date = '2026-09-24') => Date.parse(`${date}T${hhmm}:00+05:30`);
const S = 1000, MIN = 60 * S;
const show = segs => segs.map(s => `${s.state} ${new Date(s.from + 330 * MIN).toISOString().slice(11, 16)}-${new Date(s.to + 330 * MIN).toISOString().slice(11, 16)}`);

beforeEach(() => resetDb());

describe('building the periods', () => {
  const start = T('08:00');

  test('state changes become periods that cover the shift exactly', () => {
    const rows = [
      { t: start + 5 * S, st: 'IDLE', prev_t: null },
      { t: T('09:00'), st: 'RUNNING', prev_t: T('09:00') - 5 * S },
      { t: T('10:00'), st: 'ALARM', prev_t: T('10:00') - 5 * S }
    ];
    const segs = buildSegments(rows, T('11:00') - 5 * S, start, T('11:00'));
    expect(show(segs)).toEqual(['IDLE 08:00-09:00', 'RUNNING 09:00-10:00', 'ALARM 10:00-11:00']);
    expect(segs.reduce((n, s) => n + s.to - s.from, 0)).toBe(T('11:00') - start);
  });

  test('samples stopping for over a minute is Off, whatever the state was', () => {
    const rows = [
      { t: start, st: 'RUNNING', prev_t: null },
      { t: T('09:30'), st: 'RUNNING', prev_t: T('09:00') }     // nothing from 09:00 to 09:30
    ];
    const segs = buildSegments(rows, T('10:00'), start, T('10:00'));
    expect(show(segs)).toEqual(['RUNNING 08:00-09:00', 'OFF 09:00-09:30', 'RUNNING 09:30-10:00']);
  });

  test('a gap of under a minute is not Off', () => {
    const rows = [
      { t: start, st: 'RUNNING', prev_t: null },
      { t: T('09:00'), st: 'IDLE', prev_t: T('09:00') - 50 * S }
    ];
    expect(show(buildSegments(rows, T('10:00'), start, T('10:00')))).toEqual(['RUNNING 08:00-09:00', 'IDLE 09:00-10:00']);
  });

  test('nothing received yet this shift is Off from the start', () => {
    const rows = [{ t: T('08:23'), st: 'IDLE', prev_t: null }];
    expect(show(buildSegments(rows, T('09:00'), start, T('09:00')))).toEqual(['OFF 08:00-08:23', 'IDLE 08:23-09:00']);
  });

  test('a machine that went quiet is Off since its last sample', () => {
    const rows = [{ t: start, st: 'RUNNING', prev_t: null }];
    expect(show(buildSegments(rows, T('09:00'), start, T('10:00')))).toEqual(['RUNNING 08:00-09:00', 'OFF 09:00-10:00']);
  });

  test('no samples at all is one Off period', () => {
    expect(show(buildSegments([], start, start, T('09:00')))).toEqual(['OFF 08:00-09:00']);
  });

  test('a gap row with no change of state still splits around the Off', () => {
    const rows = [
      { t: start, st: 'IDLE', prev_t: null },
      { t: T('08:10'), st: 'IDLE', prev_t: T('08:05') }
    ];
    expect(show(buildSegments(rows, T('08:20'), start, T('08:20')))).toEqual(['IDLE 08:00-08:05', 'OFF 08:05-08:10', 'IDLE 08:10-08:20']);
  });
});

describe('which instance of the shift', () => {
  const day = { start_time: '08:00:00', end_time: '20:00:00' };
  const night = { start_time: '20:00:00', end_time: '08:00:00' };

  test('a day shift starts today, in plant time', () => {
    expect(shiftWindow(day, T('14:30'))).toEqual({ start: T('08:00'), end: T('20:00') });
  });

  test('a night shift after midnight began yesterday evening', () => {
    expect(shiftWindow(night, T('02:00'))).toEqual({ start: T('20:00', '2026-09-23'), end: T('08:00') });
  });

  test('a night shift before midnight began this evening', () => {
    expect(shiftWindow(night, T('22:00'))).toEqual({ start: T('20:00'), end: T('08:00', '2026-09-25') });
  });

  test('plant time, not the server zone: 01:30 IST is still the 24th', () => {
    // 20:00 UTC on the 23rd is 01:30 IST on the 24th
    expect(shiftWindow(night, Date.parse('2026-09-23T20:00:00Z')).start).toBe(T('20:00', '2026-09-23'));
  });
});

describe('machineTimeline', () => {
  const NOW = T('11:00');
  const shiftRow = { id: 5, shift_code: 'Shift 1', shift_name: 'Morning', start_time: '08:00:00', end_time: '20:00:00', break_minutes: 60 };

  function given({ machine = [{ id: 25 }], shift = [shiftRow], changes = [], last = null, breaks = [], reasons = [] } = {}) {
    mockDb.queueResponse({ rows: machine }, { rows: shift },
      { rows: changes }, { rows: [{ last }] }, breaks instanceof Error ? breaks : { rows: breaks }, { rows: reasons });
  }

  test('another company\'s machine is not found, and nothing else is read', async () => {
    mockDb.queueResponse({ rows: [] });
    expect(await tl.machineTimeline(25, 99, NOW)).toBeNull();
    expect(mockDb.calls()).toHaveLength(1);
    expect(mockDb.calls()[0].params).toEqual([25, 99]);
  });

  test('a bad id is a 400 before any query', async () => {
    await expect(tl.machineTimeline('abc', 4, NOW)).rejects.toMatchObject({ status: 400 });
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('no shift running now says so', async () => {
    given({ shift: [] });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.shift).toBeNull();
    expect(d.segments).toEqual([]);
  });

  test('reads only this machine\'s samples within the shift so far', async () => {
    given({ changes: [{ t: String(T('08:00')), st: 'RUNNING', prev_t: null }], last: String(NOW - 5 * S) });
    await tl.machineTimeline(25, 4, NOW);
    const q = mockDb.calls().find(c => /LAG\(st\)/.test(c.text));
    expect(q.params).toEqual([25, new Date(T('08:00')), new Date(NOW)]);
    expect(q.text).toMatch(/WHEN alarm THEN 'ALARM'/);
    expect(q.text).toMatch(/t - prev_t > INTERVAL '60 seconds'/);
  });

  test('breaks are placed on the shift, and their elapsed part totalled', async () => {
    given({
      changes: [{ t: String(T('08:00')), st: 'RUNNING', prev_t: null }], last: String(NOW - 5 * S),
      breaks: [{ break_name: 'Lunch', start_time: '13:00', end_time: '13:30' },
               { break_name: 'Tea Break', start_time: '10:45', end_time: '11:15' }]
    });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.breaks).toEqual([
      { name: 'Tea Break', from: T('10:45'), to: T('11:15') },
      { name: 'Lunch', from: T('13:00'), to: T('13:30') }
    ]);
    expect(d.totals.breaks).toBe(15 * MIN);           // 10:45 to now (11:00)
    expect(d.totals.RUNNING).toBe(3 * 60 * MIN);
    expect(d.breaks_configured).toBe(true);
  });

  test('a night-shift break after midnight lands on the next day', async () => {
    const night = { ...shiftRow, start_time: '20:00:00', end_time: '08:00:00' };
    given({ shift: [night], breaks: [{ break_name: 'Tea', start_time: '02:00', end_time: '02:15' }] });
    const d = await tl.machineTimeline(25, 4, T('01:00'));
    expect(d.breaks).toEqual([{ name: 'Tea', from: T('02:00'), to: T('02:15') }]);
  });

  test('before migration 028 the timeline still works, without breaks', async () => {
    given({ breaks: Object.assign(new Error('relation "shift_breaks" does not exist'), { code: '42P01' }) });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.breaks_configured).toBe(false);
    expect(d.breaks).toEqual([]);
    expect(d.segments).toEqual([{ state: 'OFF', from: T('08:00'), to: NOW }]);
  });
});

/*
 * The reasons booked this shift (7 Dec 2026). A reason entered on the
 * controller — or by a person on the Downtime page — used to reach the
 * banner and the Downtime page but never this bar.
 */
describe('downtime reasons on the timeline', () => {
  const NOW = T('11:00');
  const shiftRow = { id: 5, shift_code: 'Shift 1', shift_name: 'Morning', start_time: '08:00:00', end_time: '20:00:00', break_minutes: 60 };
  const ev = (from, to, extra = {}) => ({ from_ms: String(from), to_ms: to === null ? null : String(to), code: null, name: null, category: null, source: null, entered_by: null, ...extra });
  const quality = { code: '31', name: 'Quality check', category: 'QUALITY', source: 'controller' };

  function given({ shift = [shiftRow], changes = [], breaks = [], reasons = [] } = {}) {
    mockDb.queueResponse({ rows: [{ id: 25 }] }, { rows: shift },
      { rows: changes }, { rows: [{ last: String(NOW - 5 * S) }] }, { rows: breaks }, { rows: reasons });
  }

  test('each stop is placed on the shift: clipped to it, repeats joined, an open one running to now', async () => {
    given({
      changes: [{ t: String(T('08:00')), st: 'IDLE', prev_t: null }],
      reasons: [
        ev(T('07:30'), T('08:10'), { code: 'SET', name: ' Setup ', category: 'CHANGEOVER', entered_by: 'ravi' }),
        ev(T('09:00'), T('09:20'), quality),
        ev(T('09:20') + 30 * S, T('09:40'), quality),           // the machine booked it again 30 s later
        ev(T('10:30'), null, { code: 'TC', name: 'Tool change', category: 'PLANNED', source: 'manual', entered_by: 'anu' })
      ]
    });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.reasons).toEqual([
      { from: T('08:00'), to: T('08:10'), open: false, code: 'SET', name: 'Setup', category: 'CHANGEOVER', source: 'manual', by: 'ravi' },
      { from: T('09:00'), to: T('09:40'), open: false, code: '31', name: 'Quality check', category: 'QUALITY', source: 'controller', by: null },
      { from: T('10:30'), to: NOW, open: true, code: 'TC', name: 'Tool change', category: 'PLANNED', source: 'manual', by: 'anu' }
    ]);
  });

  test('reads only this company\'s events for this machine that touch the shift so far', async () => {
    given();
    await tl.machineTimeline(25, 4, NOW);
    const q = mockDb.calls().find(c => /FROM downtime_events/.test(c.text));
    expect(q.params).toEqual([4, 25, new Date(T('08:00')), new Date(NOW)]);
    expect(q.text).toMatch(/e\.company_id = \$1 AND e\.machine_id = \$2/);
    expect(q.text).toMatch(/e\.started_at < \$4 AND \(e\.ended_at IS NULL OR e\.ended_at > \$3\)/);
    expect(q.text).toContain("to_jsonb(e)->>'source'");      // a database without migration 068 still answers
    expect(mockDb.calls().every(c => !/INSERT|UPDATE|DELETE/.test(c.text))).toBe(true);
  });

  test('time per reason, longest first, and the idle time nobody explained', async () => {
    given({
      changes: [
        { t: String(T('08:00')), st: 'IDLE', prev_t: null },
        { t: String(T('10:00')), st: 'RUNNING', prev_t: String(T('10:00') - 5 * S) },
        { t: String(T('10:30')), st: 'IDLE', prev_t: String(T('10:30') - 5 * S) }
      ],
      breaks: [{ break_name: 'Tea Break', start_time: '10:45', end_time: '11:15' }],
      reasons: [
        ev(T('08:00'), T('08:10'), { code: 'SET', name: 'Setup', category: 'CHANGEOVER' }),
        ev(T('09:00'), T('09:40'), quality),
        ev(T('10:30'), null, { code: 'TC', name: 'Tool change', category: 'PLANNED' })
      ]
    });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.totals.reasons).toEqual([
      { code: '31', name: 'Quality check', category: 'QUALITY', ms: 40 * MIN, count: 1 },
      { code: 'TC', name: 'Tool change', category: 'PLANNED', ms: 30 * MIN, count: 1 },
      { code: 'SET', name: 'Setup', category: 'CHANGEOVER', ms: 10 * MIN, count: 1 }
    ]);
    // idle 08:00–10:00 less Setup and Quality check = 70 min; 10:30–11:00 is the
    // tool change (and partly the tea break, counted once)
    expect(d.totals.idle_without_reason).toBe(70 * MIN);
    expect(d.totals.IDLE).toBe(150 * MIN);
  });

  test('a stop logged without a reason is shown, but explains nothing', async () => {
    given({ changes: [{ t: String(T('08:00')), st: 'IDLE', prev_t: null }], reasons: [ev(T('08:00'), T('08:30'))] });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.reasons).toEqual([{ from: T('08:00'), to: T('08:30'), open: false, code: null, name: null, category: null, source: 'manual', by: null }]);
    expect(d.totals.reasons).toEqual([]);
    expect(d.totals.idle_without_reason).toBe(3 * 60 * MIN);
  });

  test('an event wholly outside the shift so far is dropped', async () => {
    given({ reasons: [ev(T('07:00'), T('08:00'), quality)] });
    expect((await tl.machineTimeline(25, 4, NOW)).reasons).toEqual([]);
  });

  test('the shift is named as people know it, the code only when no name was entered', async () => {
    given();
    expect((await tl.machineTimeline(25, 4, NOW)).shift).toMatchObject({ code: 'Shift 1', name: 'Morning' });
    given({ shift: [{ ...shiftRow, shift_name: '   ' }] });
    expect((await tl.machineTimeline(25, 4, NOW)).shift).toMatchObject({ code: 'Shift 1', name: 'Shift 1' });
    given({ shift: [{ ...shiftRow, shift_name: null }] });
    expect((await tl.machineTimeline(25, 4, NOW)).shift.name).toBe('Shift 1');
  });
});

describe('joining repeated bookings', () => {
  const { joinRepeats } = tl._internal;
  const r = (from, to, extra = {}) => ({ from, to, open: false, code: '31', name: 'Quality check', category: 'QUALITY', source: 'controller', by: null, ...extra });

  test('the same reason resumed within a minute is one stop; after a longer gap it is two', () => {
    const t0 = T('09:00');
    expect(joinRepeats([r(t0, t0 + 10 * MIN), r(t0 + 10 * MIN + 60 * S, t0 + 20 * MIN)]))
      .toEqual([r(t0, t0 + 20 * MIN)]);
    expect(joinRepeats([r(t0, t0 + 10 * MIN), r(t0 + 10 * MIN + 61 * S, t0 + 20 * MIN)])).toHaveLength(2);
  });

  test('another reason, or the same one entered by a person, stays apart', () => {
    const t0 = T('09:00');
    expect(joinRepeats([r(t0, t0 + MIN), r(t0 + MIN, t0 + 2 * MIN, { code: '7', name: 'Tool change' })])).toHaveLength(2);
    expect(joinRepeats([r(t0, t0 + MIN), r(t0 + MIN, t0 + 2 * MIN, { source: 'manual' })])).toHaveLength(2);
  });

  test('an overlapping booking inside a longer one leaves it as it was, still open', () => {
    const t0 = T('09:00');
    expect(joinRepeats([r(t0, t0 + 30 * MIN, { open: true }), r(t0 + 5 * MIN, t0 + 10 * MIN)]))
      .toEqual([r(t0, t0 + 30 * MIN, { open: true })]);
  });
});

/*
 * The jobs that ran and the parts each made (8 Dec 2026): a machine can run
 * two or three components in a shift, one after another.
 */
describe('jobs on the timeline', () => {
  const NOW = T('11:00');
  const shiftRow = { id: 5, shift_code: 'Shift 1', shift_name: 'Morning', start_time: '08:00:00', end_time: '20:00:00', break_minutes: 60 };
  const job = (id, from, to, extra = {}) => ({ id, from_ms: String(from), to_ms: to === null ? null : String(to), is_active: to === null,
    part_name: `Part ${id}`, part_number: `P-${id}`, operation_number: '10', standard_seconds: 90, ...extra });

  function given({ changes = [{ t: String(T('08:00')), st: 'RUNNING', prev_t: null }], jobs = [], hours = [] } = {}) {
    mockDb.queueResponse({ rows: [{ id: 25 }] }, { rows: [shiftRow] },
      { rows: changes }, { rows: [{ last: String(NOW - 5 * S) }] }, { rows: [] }, { rows: [] },
      { rows: jobs }, { rows: hours });
  }

  test('each job is placed on the shift with the parts it made; the totals add up', async () => {
    given({
      jobs: [job(7, T('06:00'), T('09:30')), job(8, T('09:30'), null, { standard_seconds: 120 })],
      hours: [{ h: String(T('08:00')), produced: 40 }, { h: String(T('09:00')), produced: 30 }, { h: String(T('10:00')), produced: 25 }]
    });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.jobs.map(j => [j.id, j.from, j.to, j.open, j.parts])).toEqual([
      [7, T('08:00'), T('09:30'), false, 55],
      [8, T('09:30'), NOW, true, 40]
    ]);
    expect(d.totals.parts).toBe(95);
    expect(d.totals.parts_without_job).toBe(0);
    expect(d.window).toEqual({ kind: 'shift', date: '2026-09-24', start: T('08:00'), end: T('20:00') });
  });

  test('reads this shift\'s output and this company\'s jobs, nothing else', async () => {
    given();
    await tl.machineTimeline(25, 4, NOW);
    const hours = mockDb.calls().find(c => /FROM production_hourly/.test(c.text));
    expect(hours.params).toEqual([4, 25, new Date(T('08:00')), new Date(NOW), 5]);
    expect(hours.text).toMatch(/AND shift_id = \$5/);
    const jobs = mockDb.calls().find(c => /FROM machine_current_job/.test(c.text));
    expect(jobs.params).toEqual([4, 25, new Date(T('08:00')), new Date(NOW)]);
  });

  test('parts made with no job set are counted apart', async () => {
    given({ hours: [{ h: String(T('08:00')), produced: 12 }] });
    const d = await tl.machineTimeline(25, 4, NOW);
    expect(d.jobs).toEqual([]);
    expect(d.totals).toMatchObject({ parts: 12, parts_without_job: 12 });
  });
});

/*
 * What one shift made, and each job's part of it — for the Quality page,
 * which holds a component's rejected and rework parts to what it made
 * (10 Dec 2026). The same split as the jobs table on the bar.
 */
describe('shiftParts', () => {
  const shiftRow = { id: 5, start_time: '08:00:00', end_time: '20:00:00' };
  const job = (id, component_id, from, to) => ({ id, component_id, from_ms: String(from), to_ms: to === null ? null : String(to),
    is_active: to === null, part_name: `Part ${id}`, part_number: null, operation_number: null, standard_seconds: 60 });
  function given({ shift = [shiftRow], jobs = [], hours = [], now = T('11:00') } = {}) {
    mockDb.queueResponse({ rows: shift },
      { rows: [{ t: String(T('08:00')), st: 'RUNNING', prev_t: null }] }, { rows: [{ last: String(now - 5 * S) }] },
      { rows: jobs }, { rows: hours });
  }
  const args = (now = T('11:00')) => ({ machineId: 25, companyId: 4, shiftId: 5, date: '2026-09-24', nowMs: now });

  test('the parts of each job, with its component; the jobs and the rest add up to the shift\'s output', async () => {
    given({
      jobs: [job(7, '31', T('06:00'), T('09:30')), job(8, '32', T('09:30'), null)],
      hours: [{ h: String(T('08:00')), produced: 40 }, { h: String(T('09:00')), produced: 30 }, { h: String(T('10:00')), produced: 25 }]
    });
    const made = await tl.shiftParts(args());
    expect(made).toMatchObject({ started: true, live: true, start: T('08:00'), end: T('20:00'), total: 95, without_job: 0 });
    expect(made.jobs.map(j => [j.component_id, j.parts])).toEqual([[31, 55], [32, 40]]);
    // this company's shift; the samples and jobs up to now; the output of the whole shift
    expect(mockDb.calls()[0].params).toEqual([5, 4]);
    const jobs = mockDb.calls().find(c => /FROM machine_current_job/.test(c.text));
    expect(jobs.params).toEqual([4, 25, new Date(T('08:00')), new Date(T('11:00'))]);
    const hours = mockDb.calls().find(c => /FROM production_hourly/.test(c.text));
    expect(hours.params).toEqual([4, 25, new Date(T('08:00')), new Date(T('20:00')), 5]);
  });

  test('output in an hour past now (a controller clock ahead) still counts, with no job', async () => {
    given({ jobs: [job(7, '31', T('08:00'), null)],
      hours: [{ h: String(T('10:00')), produced: 20 }, { h: String(T('11:00')), produced: 3 }] });
    const made = await tl.shiftParts(args());
    expect(made).toMatchObject({ total: 23, without_job: 3 });
    expect(made.jobs.map(j => j.parts)).toEqual([20]);
  });

  test('a shift not started yet made nothing, and no samples are read', async () => {
    given();
    const made = await tl.shiftParts(args(T('07:00')));
    expect(made).toMatchObject({ started: false, live: false, total: 0, without_job: 0, jobs: [] });
    expect(mockDb.calls()).toHaveLength(1);
  });

  test('a shift that is not this company\'s is not found', async () => {
    given({ shift: [] });
    await expect(tl.shiftParts(args())).rejects.toMatchObject({ status: 404, message: 'Shift not found' });
  });
});

/*
 * The same bar on the Charts page for any shift on any date, or the whole
 * production day (8 Dec 2026).
 */
describe('historyTimeline', () => {
  const morning = { id: 5, shift_code: 'S1', shift_name: 'Morning', start_time: '08:00:00', end_time: '20:00:00', break_minutes: 60 };
  const night = { id: 6, shift_code: 'S2', shift_name: '', start_time: '20:00:00', end_time: '08:00:00', break_minutes: 30 };
  const AFTER = T('12:00', '2026-09-26');

  function given({ machine = [{ id: 25 }], shifts = [morning, night], breaks = [], changes = [], hours = [] } = {}) {
    mockDb.queueResponse({ rows: machine }, { rows: shifts },
      { rows: changes }, { rows: [{ last: null }] }, { rows: breaks }, { rows: [] }, { rows: [] }, { rows: hours });
  }

  test('one shift as it ran on the date: an overnight one into the next morning', async () => {
    given({ shifts: [night] });
    const d = await tl.historyTimeline({ machineId: 25, companyId: 4, date: '2026-09-24', shiftId: '6', nowMs: AFTER });
    expect(d.window).toEqual({ kind: 'shift', date: '2026-09-24', start: T('20:00'), end: T('08:00', '2026-09-25') });
    expect(d.shift).toMatchObject({ id: 6, code: 'S2', name: 'S2' });
    expect(d).toMatchObject({ live: false, upcoming: false });
    expect(d.segments).toEqual([{ state: 'OFF', from: T('20:00'), to: T('08:00', '2026-09-25') }]);
    const q = mockDb.calls()[1];
    expect(q.params).toEqual([6, 4]);
    expect(q.text).toMatch(/WHERE id = \$1 AND company_id = \$2/);
    expect(mockDb.calls().find(c => /FROM production_hourly/.test(c.text)).params.at(-1)).toBe(6);
  });

  test('no shift: the production day from the first shift\'s start to the last one\'s end, each shift\'s breaks on it', async () => {
    given({
      breaks: [
        { shift_id: 5, break_name: 'Lunch', start_time: '13:00', end_time: '13:30' },
        { shift_id: 6, break_name: 'Dinner', start_time: '00:30', end_time: '01:00' }
      ]
    });
    const d = await tl.historyTimeline({ machineId: 25, companyId: 4, date: '2026-09-24', nowMs: AFTER });
    expect(d.window).toEqual({ kind: 'day', date: '2026-09-24', start: T('08:00'), end: T('08:00', '2026-09-25') });
    expect(d.shift).toBeNull();
    expect(d.shifts.map(s => [s.name, s.start, s.end])).toEqual([
      ['Morning', T('08:00'), T('20:00')], ['S2', T('20:00'), T('08:00', '2026-09-25')]
    ]);
    expect(d.breaks).toEqual([
      { name: 'Lunch', from: T('13:00'), to: T('13:30') },
      { name: 'Dinner', from: T('00:30', '2026-09-25'), to: T('01:00', '2026-09-25') }
    ]);
    expect(d.totals.breaks).toBe(60 * MIN);
    const breaks = mockDb.calls().find(c => /FROM shift_breaks/.test(c.text));
    expect(breaks.params).toEqual([[5, 6], 4]);
    const hours = mockDb.calls().find(c => /FROM production_hourly/.test(c.text));
    expect(hours.text).not.toMatch(/shift_id/);
    expect(mockDb.calls()[1].text).toMatch(/is_active = true/);
  });

  test('with no shifts set up, the calendar day in plant time', async () => {
    given({ shifts: [] });
    const d = await tl.historyTimeline({ machineId: 25, companyId: 4, date: '2026-09-24', nowMs: AFTER });
    expect(d.window).toEqual({ kind: 'day', date: '2026-09-24', start: T('00:00'), end: T('00:00', '2026-09-25') });
  });

  test('a shift running now is drawn up to now and marked live', async () => {
    given({ shifts: [morning], changes: [{ t: String(T('08:00')), st: 'RUNNING', prev_t: null }] });
    const d = await tl.historyTimeline({ machineId: 25, companyId: 4, date: '2026-09-24', shiftId: 5, nowMs: T('10:00') });
    expect(d.live).toBe(true);
    expect(d.totals.elapsed).toBe(2 * 60 * MIN);
  });

  test('a shift not started yet reads no samples and says so', async () => {
    mockDb.queueResponse({ rows: [{ id: 25 }] }, { rows: [morning] });
    const d = await tl.historyTimeline({ machineId: 25, companyId: 4, date: '2026-09-25', shiftId: 5, nowMs: T('10:00') });
    expect(d).toMatchObject({ upcoming: true, live: false, segments: [], jobs: [], totals: null });
    expect(mockDb.calls()).toHaveLength(2);
  });

  test('another company\'s machine is not found, and nothing else is read', async () => {
    mockDb.queueResponse({ rows: [] });
    expect(await tl.historyTimeline({ machineId: 25, companyId: 99, date: '2026-09-24', nowMs: AFTER })).toBeNull();
    expect(mockDb.calls()).toHaveLength(1);
  });

  test('another company\'s shift is a 404', async () => {
    mockDb.queueResponse({ rows: [{ id: 25 }] }, { rows: [] });
    await expect(tl.historyTimeline({ machineId: 25, companyId: 4, date: '2026-09-24', shiftId: 77, nowMs: AFTER }))
      .rejects.toMatchObject({ status: 404, message: 'Shift not found' });
  });

  test.each([
    [{ machineId: 'x', date: '2026-09-24' }, /machine_id/],
    [{ machineId: 25, date: '2026-02-31' }, /not a valid date/],
    [{ machineId: 25, date: '24/09/2026' }, /YYYY-MM-DD/],
    [{ machineId: 25, date: '2026-09-24', shiftId: '-1' }, /shift_id/]
  ])('a bad request is a 400 before any query: %j', async (args, message) => {
    await expect(tl.historyTimeline({ companyId: 4, nowMs: AFTER, ...args })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(message) });
    expect(mockDb.calls()).toHaveLength(0);
  });
});
