/*
 * The assistant's figure check (assistant.validation) — 30 Nov 2026, the
 * user: "the AI is not accurate for customers; database data accuracy is very
 * important". Two faults are pinned here:
 *   - correct answers were thrown away: dates ("22 Oct 2026"), clock times
 *     ("11:35 am") and durations ("1 h 20 min") failed the check, and the
 *     person got a raw list of database values instead of the answer;
 *   - a figure of the wrong machine passed: "VMC - 12 - F made 25 parts" when
 *     VMC - 13 - M made the 25 — the number was in the read, only not that
 *     machine's.
 */
const { inspect } = require('../../src/assistant/assistant.validation');

const production = {
  report: 'Production', period: { from: '2026-10-22', to: '2026-10-22' }, filters: { machine: null, shift: null }, records: 2,
  totals: { parts: 65, run_hours: 1.33, energy_kwh: 5.1, efficiency_pct: 64.29 },
  by_machine: [{ name: 'VMC - 12 - F', parts: 40, run_hours: 0.83, idle_hours: 0.17 }, { name: 'VMC - 13 - M', parts: 25, run_hours: 0.5, idle_hours: 0.5 }],
  machines_listed: 2, machines_total: 2,
  by_shift: [{ name: 'Morning', parts: 40, run_hours: 0.83, idle_hours: 0.17 }, { name: 'Night', parts: 25, run_hours: 0.5, idle_hours: 0.5 }]
};
const status = {
  as_of: '22 Oct 2026, 11:35 am', machines_total: 3, running: 2, idle: 0, alarm: 1, offline: 0, unknown: 0,
  machines: [{ name: 'VMC - 12 - F', state: 'running', last_data: '22 Oct 2026, 11:35 am' }]
};
const check = (text, ...data) => inspect(text, data.map(d => ({ data: d })), { today: '2026-10-22' });

describe('correct answers pass, written as people write them', () => {
  test.each([
    ['On 22 Oct 2026 the machines made 65 parts.', production],
    ['Today (Thursday, 22 Oct) 65 parts were made.', production],
    ['On October 22, 2026: 65 parts.', production],
    ['2026-10-22: 65 parts.', production],
    ['Run time was 1 h 20 min across both machines.', production],
    ['Run time was 1 hour 20 minutes.', production],
    ['VMC - 12 - F made 40 parts in 50 min of run time.', production],
    ['Efficiency was 64.3%.', production],
    ['As of 11:35 am, 2 of 3 machines are running and 1 is in alarm.', status],
    ['VMC - 12 - F made 40 of the 65 parts.', production],
    ['- VMC - 12 - F: 40 pcs\n- VMC - 13 - M: 25 pcs', production],
    ['The Morning shift made 40 parts and the Night shift 25.', production]
  ])('%s', (text, data) => {
    expect(check(text, data)).toMatchObject({ valid: true, unsupported: [], misattributed: [] });
  });

  test('today is a known day even when no read names it', () => {
    expect(check('As of today, 22 Oct, 2 machines are running.', { machines_total: 3, running: 2 }).valid).toBe(true);
  });
});

describe('invented figures still fail', () => {
  test.each([
    ['a figure no read has', 'Today the machines made 66 parts.', ['66']],
    ['a day outside the period read', 'On 23 Oct 2026 the machines made 65 parts.', ['23', '2026']],
    ['a duration no read has', 'Run time was 1 h 45 min.', ['45']],              // (1 is the run time, 1.33 h, rounded)
    ['a clock time no read has', 'As of 9:15 am 65 parts were made.', ['9', '15']]
  ])('%s', (_what, text, unsupported) => {
    const r = check(text, production);
    expect(r.valid).toBe(false);
    expect(r.unsupported).toEqual(unsupported);
  });
});

describe('each figure belongs to what it is written with', () => {
  test('another machine\'s figure, next to this machine, fails', () => {
    const r = check('VMC - 12 - F made 25 parts.', production);
    expect(r).toMatchObject({ valid: false, unsupported: [], misattributed: ['25'] });
  });

  test('a swapped pair on two lines fails on both', () => {
    const r = check('- VMC - 12 - F: 25 pcs\n- VMC - 13 - M: 40 pcs', production);
    expect(r.misattributed).toEqual(['25', '40']);
  });

  test('another shift\'s figure fails too', () => {
    expect(check('The Night shift made 40 parts.', production).misattributed).toEqual(['40']);
  });

  test('one machine compared across two reads: its own change passes, another\'s does not', () => {
    const week = oee => ({ report: 'OEE', period: { from: '2026-10-20', to: '2026-10-22' }, overall: { oee_pct: 61.2 },
      machines: [{ name: 'VMC - 12 - F', oee_pct: oee, parts: 500 }, { name: 'HMC - 7 - F', oee_pct: 50, parts: 300 }] });
    const lastWeek = { ...week(66.9), period: { from: '2026-10-13', to: '2026-10-19' } };
    expect(check('VMC - 12 - F: OEE 70% this week, up 3.1 points from 66.9%.', week(70), lastWeek).valid).toBe(true);
    expect(check('HMC - 7 - F: OEE up 3.1 points.', week(70), lastWeek).misattributed).toEqual(['3.1']);
  });
});
