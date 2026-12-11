/*
 * The machine page names the last downtime reason beside "Idle" (7 Dec 2026)
 * and the shift by its name, not its code.
 */
const answers = [];
const calls = [];
jest.mock('../../src/db', () => ({
  query: jest.fn(async (text, params) => {
    calls.push({ text, params });
    const hit = answers.find(([re]) => re.test(text));
    return { rows: hit ? hit[1] : [] };
  })
}));
const service = require('../../src/dashboard/dashboard.service');

const NOW = Date.parse('2026-11-24T12:00:00+05:30');
const SHIFT = /SELECT id, shift_code, shift_name, start_time, end_time, break_minutes\s+FROM shifts/;
const LAST = /FROM downtime_events e\s+JOIN downtime_reasons r[\s\S]*ORDER BY e\.started_at DESC, e\.id DESC/;
const morning = { id: 5, shift_code: 'S1', shift_name: 'Morning', start_time: '08:00:00', end_time: '20:00:00' };

function given({ shift = [morning], last = [] } = {}) {
  answers.length = 0;
  calls.length = 0;
  answers.push(
    [/FROM machines\s+WHERE id = \$1 AND company_id = \$2/, [{ id: 19, machine_serial_no: 'VMC19', image_url: null }]],
    [/FROM telemetry_raw\s+WHERE machine_id = \$1\s+AND company_id = \$2/,
      [{ machine_status: 'IDLE', received_at: new Date(NOW - 1000) }]],
    [SHIFT, shift],
    [LAST, last]
  );
}
beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
afterEach(() => jest.useRealTimers());

describe('the last downtime reason', () => {
  test('is the latest reason booked this shift, as the page shows it', async () => {
    given({ last: [{ started_at: new Date('2026-11-24T05:42:00Z'), ended_at: null, code: '31', name: ' Quality check ',
      category: 'QUALITY', source: 'controller', entered_by: null }] });
    const data = await service.machineDetail(null, 19, 4);
    expect(data.last_downtime).toEqual({
      reason: { code: '31', name: 'Quality check', category: 'QUALITY' },
      started_at: '2026-11-24T05:42:00.000Z', ended_at: null, source: 'controller', entered_by: null
    });
  });

  test('a reason a person entered says who, and when it ended', async () => {
    given({ last: [{ started_at: '2026-11-24T04:00:00Z', ended_at: '2026-11-24T04:20:00Z', code: 'TC', name: 'Tool change',
      category: 'PLANNED', source: null, entered_by: 'ravi' }] });
    expect((await service.machineDetail(null, 19, 4)).last_downtime).toEqual({
      reason: { code: 'TC', name: 'Tool change', category: 'PLANNED' },
      started_at: '2026-11-24T04:00:00.000Z', ended_at: '2026-11-24T04:20:00.000Z', source: 'manual', entered_by: 'ravi'
    });
  });

  test('none booked is null, and it never sits inside the live block', async () => {
    given();
    const data = await service.machineDetail(null, 19, 4);
    expect(data.last_downtime).toBeNull();
    expect(data.live).not.toHaveProperty('last_downtime');
  });

  test('is read for this company and machine, from the start of the shift, newest first', async () => {
    given();
    await service.machineDetail(null, 19, 4);
    const q = calls.find(c => LAST.test(c.text));
    expect(q.params).toEqual([4, 19, new Date('2026-11-24T08:00:00+05:30')]);
    expect(q.text).toMatch(/e\.company_id = \$1 AND e\.machine_id = \$2/);
    expect(q.text).toMatch(/e\.ended_at IS NULL OR e\.ended_at > \$3/);
    expect(q.text).toMatch(/ORDER BY e\.started_at DESC, e\.id DESC\s+LIMIT 1/);
    expect(q.text).toContain("to_jsonb(e)->>'source'");
    // a stop logged without a reason says nothing, so only events with one are read
    expect(q.text).not.toMatch(/LEFT JOIN downtime_reasons/);
    expect(calls.every(c => !/INSERT|UPDATE|DELETE/.test(c.text))).toBe(true);
  });

  test('with no shift running it looks back twelve hours', async () => {
    given({ shift: [] });
    await service.machineDetail(null, 19, 4);
    expect(calls.find(c => LAST.test(c.text)).params[2]).toEqual(new Date(NOW - 12 * 3600 * 1000));
  });

  test('another company\'s machine reads no downtime at all', async () => {
    answers.length = 0;
    calls.length = 0;
    expect(await service.machineDetail(null, 19, 99)).toBeNull();
    expect(calls.some(c => /downtime_events/.test(c.text))).toBe(false);
  });
});

describe('the shift on the machine page', () => {
  test('carries its name; the code stays for anything keyed on it', async () => {
    given();
    expect((await service.machineDetail(null, 19, 4)).shift).toEqual({ id: 5, shift_code: 'S1', shift_name: 'Morning' });
  });

  test('a shift saved without a name is called by its code', async () => {
    given({ shift: [{ ...morning, shift_name: '  ' }] });
    expect((await service.machineDetail(null, 19, 4)).shift.shift_name).toBe('S1');
  });

  test('no shift running has no name', async () => {
    given({ shift: [] });
    expect((await service.machineDetail(null, 19, 4)).shift).toEqual({ id: null, shift_code: '--', shift_name: null });
  });
});
