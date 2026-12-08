/*
 * The machine page's Cycle Time chart (7 Dec 2026): parts and running time
 * per hour, and the standard cycle time of the job on the machine now — the
 * same component cycle time OEE's performance is measured against.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const { cycleTrend, getCycleTime, currentStandard } = require('../../src/dashboard/cycle-time.controller');

const NOW = Date.parse('2026-11-24T10:00:00Z');        // 15:30 IST
const today = { from: '2026-11-24T00:00:00+05:30', to: '2026-11-24T23:59:59.999+05:30' };
const yesterday = { from: '2026-11-23T00:00:00+05:30', to: '2026-11-23T23:59:59.999+05:30' };

beforeEach(() => { resetDb(); jest.useFakeTimers().setSystemTime(NOW); });
afterEach(() => jest.useRealTimers());

describe('each hour', () => {
  test('carries its running time, so a day can be averaged as total run ÷ total parts', () => {
    expect(cycleTrend([
      { hour_start: 'a', produced: '20', run_seconds: '3599.6' },
      { hour_start: 'b', produced: 0, run_seconds: 1200 },
      { hour_start: 'c', produced: 5, run_seconds: null },
      { hour_start: 'd', produced: 5, run_seconds: -4 }
    ])).toEqual([
      { hour_start: 'a', produced: 20, run_seconds: 3600, cycle_seconds: 180 },
      { hour_start: 'b', produced: 0, run_seconds: 1200, cycle_seconds: null },
      { hour_start: 'c', produced: 5, run_seconds: null, cycle_seconds: null },
      { hour_start: 'd', produced: 5, run_seconds: null, cycle_seconds: null }
    ]);
  });
});

describe('the standard cycle time', () => {
  test('is the active job\'s component cycle time, for this company and machine', async () => {
    mockDb.queueResponse({ rows: [{ seconds: 95.04, part_name: 'Gear housing', part_number: 'GH-2207' }] });
    expect(await currentStandard(19, 4, today)).toEqual({ seconds: 95, part_name: 'Gear housing', part_number: 'GH-2207' });
    const q = mockDb.calls()[0];
    expect(q.params).toEqual([19, 4]);
    expect(q.text).toMatch(/FROM machine_current_job j\s+JOIN components c ON c\.id = j\.component_id AND c\.company_id = \$2/);
    expect(q.text).toMatch(/j\.machine_id = \$1 AND j\.company_id = \$2 AND j\.is_active = TRUE/);
  });

  test('is not shown for a day that is over: that day may have run another part', async () => {
    expect(await currentStandard(19, 4, yesterday)).toBeNull();
    expect(mockDb.calls()).toHaveLength(0);
  });

  test.each([[[]], [[{ seconds: null }]], [[{ seconds: 0 }]], [[{ seconds: 'n/a' }]]])(
    'no job, or a job without a cycle time, has none: %j', async rows => {
      mockDb.queueResponse({ rows });
      expect(await currentStandard(19, 4, today)).toBeNull();
    });

  test('comes back with the hours', async () => {
    mockDb.queueResponse(
      { rows: [{ id: 19, machine_serial_no: 'VMC19' }] },
      { rows: [{ hour_start: '2026-11-24T03:30:00Z', produced: 30, run_seconds: 2880 }] },
      { rows: [{ seconds: 95, part_name: 'Gear housing', part_number: null }] });
    const data = await getCycleTime(19, 4, { date: '2026-11-24' });
    expect(data.points).toEqual([{ hour_start: '2026-11-24T03:30:00Z', produced: 30, run_seconds: 2880, cycle_seconds: 96,
      standard_seconds: null, part_name: null, part_number: null }]);
    expect(data.standard).toEqual({ seconds: 95, part_name: 'Gear housing', part_number: null });
  });

  test('an earlier date has no standard "now": that day may have run another part', async () => {
    mockDb.queueResponse({ rows: [{ id: 19, machine_serial_no: 'VMC19' }] }, { rows: [] });
    const data = await getCycleTime(19, 4, { date: '2026-11-23' });
    expect(data.standard).toBeNull();
    expect(mockDb.calls().some(c => /is_active = TRUE\s+LIMIT 1/.test(c.text))).toBe(false);
  });
});

/*
 * Two or three components in a day (8 Dec 2026): each hour is measured
 * against the standard of the job that ran in it, not the one on now.
 */
describe('each hour\'s standard', () => {
  const IST = (hhmm, date = '2026-11-24') => Date.parse(`${date}T${hhmm}:00+05:30`);
  const job = (id, from, to, extra = {}) => ({ id, from_ms: String(from), to_ms: to === null ? null : String(to), is_active: to === null,
    part_name: `Part ${id}`, part_number: `P-${id}`, operation_number: '10', standard_seconds: 90, ...extra });

  test('is the job that ran in the hour; an hour two jobs shared takes the longer one', async () => {
    mockDb.queueResponse(
      { rows: [{ id: 19, machine_serial_no: 'VMC19' }] },
      { rows: [
        { hour_start: new Date(IST('09:00')), produced: 30, run_seconds: 2880 },
        { hour_start: new Date(IST('10:00')), produced: 20, run_seconds: 2400 },
        { hour_start: new Date(IST('11:00')), produced: 25, run_seconds: 3000 }
      ] },
      { rows: [{ seconds: 120, part_name: 'Part 8', part_number: 'P-8' }] },
      { rows: [
        job(7, IST('08:00'), IST('10:40'), { standard_seconds: 95.04 }),   // 40 min of the 10:00 hour
        job(8, IST('10:40'), null, { standard_seconds: 120 })              // 20 min of it, and on since
      ] });
    const data = await getCycleTime(19, 4, { date: '2026-11-24' });
    expect(data.points.map(p => [p.standard_seconds, p.part_number])).toEqual([[95, 'P-7'], [95, 'P-7'], [120, 'P-8']]);
    expect(data.jobs).toEqual([
      { from: IST('08:00'), to: IST('10:40'), open: false, part_name: 'Part 7', part_number: 'P-7', operation_number: '10', standard_seconds: 95 },
      { from: IST('10:40'), to: NOW, open: true, part_name: 'Part 8', part_number: 'P-8', operation_number: '10', standard_seconds: 120 }
    ]);
    const q = mockDb.calls().find(c => /FROM machine_current_job j\s+LEFT JOIN components/.test(c.text));
    expect(q.params).toEqual([4, 19, new Date(IST('00:00')), new Date(NOW)]);
  });

  test('an earlier day is measured against the jobs it ran', async () => {
    mockDb.queueResponse(
      { rows: [{ id: 19, machine_serial_no: 'VMC19' }] },
      { rows: [{ hour_start: '2026-11-23T04:30:00Z', produced: 10, run_seconds: 1000 }] },   // 10:00 IST
      { rows: [job(5, IST('06:00', '2026-11-23'), IST('18:00', '2026-11-23'), { standard_seconds: 100 })] });
    const data = await getCycleTime(19, 4, { date: '2026-11-23' });
    expect(data.standard).toBeNull();
    expect(data.points[0]).toMatchObject({ cycle_seconds: 100, standard_seconds: 100, part_name: 'Part 5' });
  });

  test('a day still to come reads no jobs', async () => {
    mockDb.queueResponse({ rows: [{ id: 19, machine_serial_no: 'VMC19' }] }, { rows: [] });
    const data = await getCycleTime(19, 4, { date: '2026-11-25' });
    expect(data.jobs).toEqual([]);
    expect(mockDb.calls().some(c => /machine_current_job/.test(c.text))).toBe(false);
  });
});
