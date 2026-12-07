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
    expect(data.points).toEqual([{ hour_start: '2026-11-24T03:30:00Z', produced: 30, run_seconds: 2880, cycle_seconds: 96 }]);
    expect(data.standard).toEqual({ seconds: 95, part_name: 'Gear housing', part_number: null });
  });

  test('an earlier date reads no job at all', async () => {
    mockDb.queueResponse({ rows: [{ id: 19, machine_serial_no: 'VMC19' }] }, { rows: [] });
    const data = await getCycleTime(19, 4, { date: '2026-11-23' });
    expect(data.standard).toBeNull();
    expect(mockDb.calls().some(c => /machine_current_job/.test(c.text))).toBe(false);
  });
});
