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
