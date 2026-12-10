/*
 * The jobs a machine ran in a stretch of time and the parts each made (8 Dec
 * 2026): a machine can run two or three components in a day, one after
 * another. The jobs' parts must always add up to the hours' recorded output,
 * or the jobs table would disagree with the page's own total.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const { jobRuns, jobParts, jobFor, _internal: { placeJobs, shareOut } } = require('../../src/dashboard/job-runs');

const T = (hhmm, date = '2026-12-08') => Date.parse(`${date}T${hhmm}:00+05:30`);
const MIN = 60 * 1000;
const row = (id, from, to, extra = {}) => ({
  id, from_ms: String(from), to_ms: to === null ? null : String(to), is_active: to === null,
  part_name: `Part ${id}`, part_number: `P-${id}`, operation_number: '20', standard_seconds: 60, ...extra
});

beforeEach(() => resetDb());

describe('placing the jobs on the stretch', () => {
  const start = T('08:00'), upto = T('14:00');

  test('clipped to the stretch, in the order they ran; one still on runs to now', () => {
    const jobs = placeJobs([row(1, T('06:00'), T('10:00')), row(2, T('10:05'), null)], start, upto);
    expect(jobs).toEqual([
      { id: 1, component_id: null, from: start, to: T('10:00'), open: false, part_name: 'Part 1', part_number: 'P-1', operation_number: '20', standard_seconds: 60 },
      { id: 2, component_id: null, from: T('10:05'), to: upto, open: true, part_name: 'Part 2', part_number: 'P-2', operation_number: '20', standard_seconds: 60 }
    ]);
  });

  test('each job keeps the component it was started for (the Quality page holds rejects to it)', () => {
    const [j] = placeJobs([row(1, start, null, { component_id: '31' })], start, upto);
    expect(j.component_id).toBe(31);
  });

  test('a job started back-dated over the one before cuts that one short', () => {
    const jobs = placeJobs([row(1, T('08:00'), T('11:00')), row(2, T('10:00'), T('12:00'))], start, upto);
    expect(jobs.map(j => [j.id, j.from, j.to])).toEqual([[1, T('08:00'), T('10:00')], [2, T('10:00'), T('12:00')]]);
  });

  test('a job with nothing left inside the stretch is dropped', () => {
    expect(placeJobs([row(1, T('06:00'), T('08:00'))], start, upto)).toEqual([]);
  });

  test('a blank name, number or operation is no value; a standard of 0 is none', () => {
    const [j] = placeJobs([row(1, start, null, { part_name: '  ', part_number: null, operation_number: '', standard_seconds: 0 })], start, upto);
    expect(j).toMatchObject({ part_name: null, part_number: null, operation_number: null, standard_seconds: null });
  });

  test('reads only this company\'s jobs on this machine that touch the stretch', async () => {
    mockDb.queueResponse({ rows: [row(1, start, null)] });
    await jobRuns(25, 4, start, upto);
    const q = mockDb.calls()[0];
    expect(q.params).toEqual([4, 25, new Date(start), new Date(upto)]);
    expect(q.text).toMatch(/j\.company_id = \$1 AND j\.machine_id = \$2/);
    expect(q.text).toMatch(/j\.started_at < \$4/);
    expect(q.text).toMatch(/j\.ended_at > \$3 OR \(j\.ended_at IS NULL AND j\.is_active\)/);
    expect(q.text).toMatch(/LEFT JOIN components c ON c\.id = j\.component_id AND c\.company_id = j\.company_id/);
  });
});

describe('sharing whole parts', () => {
  test('in proportion, the remainder to the largest fractions, always adding up', () => {
    expect(shareOut(10, [1, 1, 1])).toEqual([4, 3, 3]);
    expect(shareOut(7, [3, 1])).toEqual([5, 2]);
    expect(shareOut(5, [0, 0])).toEqual([0, 0]);
    expect(shareOut(0, [1, 2])).toEqual([0, 0]);
    for (const total of [1, 9, 37, 101]) {
      expect(shareOut(total, [0.3, 2.9, 1.1, 0]).reduce((a, b) => a + b, 0)).toBe(total);
    }
  });
});

describe('the parts each job made', () => {
  const start = T('08:00'), upto = T('11:00');
  const seg = (state, from, to) => ({ state, from, to });

  test('an hour two jobs shared is split by the running time each had in it', () => {
    const jobs = placeJobs([row(1, start, T('09:30')), row(2, T('09:30'), null)], start, upto);
    const segments = [
      seg('RUNNING', start, T('09:15')),        // job 1 ran 15 min of the 09:00 hour
      seg('IDLE', T('09:15'), T('09:45')),      // the changeover makes nothing
      seg('RUNNING', T('09:45'), upto)          // job 2 ran 15 min of it
    ];
    const hours = [{ start: T('08:00'), produced: 30 }, { start: T('09:00'), produced: 10 }, { start: T('10:00'), produced: 20 }];
    const out = jobParts(jobs, hours, segments, start, upto);
    expect(out.jobs.map(j => j.parts)).toEqual([35, 25]);
    expect(out.without_job).toBe(0);
    expect(out.total).toBe(60);
    expect(out.jobs[0].run_ms).toBe(75 * MIN);
    expect(out.jobs[0].avg_cycle_seconds).toBe(Math.round((75 * 60 / 35) * 10) / 10);
  });

  test('parts made with no job on the machine are counted apart', () => {
    const jobs = placeJobs([row(1, T('09:00'), null)], start, upto);
    const segments = [seg('RUNNING', start, upto)];
    const out = jobParts(jobs, [{ start: T('08:00'), produced: 12 }, { start: T('09:00'), produced: 15 }], segments, start, upto);
    expect(out.jobs[0].parts).toBe(15);
    expect(out.without_job).toBe(12);
    expect(out.jobs[0].parts + out.without_job).toBe(out.total);
  });

  test('an hour with no running time on record is shared by the time each job was on', () => {
    const jobs = placeJobs([row(1, start, T('08:45')), row(2, T('08:45'), null)], start, upto);
    const out = jobParts(jobs, [{ start: T('08:00'), produced: 8 }], [seg('OFF', start, upto)], start, upto);
    expect(out.jobs.map(j => j.parts)).toEqual([6, 2]);
    expect(out.jobs.every(j => j.avg_cycle_seconds === null)).toBe(true);   // no running time to divide
  });

  test('no jobs at all: everything is without a job', () => {
    const out = jobParts([], [{ start: T('08:00'), produced: 5 }], [seg('RUNNING', start, upto)], start, upto);
    expect(out).toEqual({ jobs: [], without_job: 5, total: 5 });
  });

  test('a bad or negative count is no parts', () => {
    const jobs = placeJobs([row(1, start, null)], start, upto);
    const out = jobParts(jobs, [{ start: T('08:00'), produced: -3 }, { start: T('09:00'), produced: 'x' }], [seg('RUNNING', start, upto)], start, upto);
    expect(out.total).toBe(0);
    expect(out.jobs[0].parts).toBe(0);
    expect(out.jobs[0].avg_cycle_seconds).toBeNull();
  });
});

describe('the job of an hour', () => {
  test('is the one on for most of it', () => {
    const jobs = placeJobs([row(1, T('08:00'), T('09:20')), row(2, T('09:20'), null)], T('08:00'), T('12:00'));
    expect(jobFor(jobs, T('09:00'), T('10:00')).id).toBe(2);
    expect(jobFor(jobs, T('08:00'), T('09:00')).id).toBe(1);
    expect(jobFor(jobs, T('12:00'), T('13:00'))).toBeNull();
  });
});
