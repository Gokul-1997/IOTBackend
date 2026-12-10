/*
 * Unit tests for quality.service.js
 *
 * Covers:
 *  getQualityDashboardService
 *    TC-QS-01  returns machine + production + oee + hourly
 *    TC-QS-02  accepted = produced - reject - rework
 *    TC-QS-03  accepted is clamped to 0 when reject+rework > produced
 *    TC-QS-04  quality_percent is unknown when produced = 0
 *    TC-QS-05  OEE = 0 when no production data
 *    TC-QS-06  upserts oee_shift_summary when produced > 0
 *    TC-QS-07  does NOT upsert oee_shift_summary when produced = 0
 *    TC-QS-08  uses COALESCE(shift_date, created_at::date) to read quality entries
 *
 *  upsertQualityEntryService — reason lines (8 Dec 2026): each reason with
 *  its own quantity is a row of its own; a save replaces the saved lines.
 *    TC-QU-01  creates the lines when none exist
 *    TC-QU-02  replaces the lines saved for the same machine+shift+date
 *    TC-QU-03  stores shift_date on every line
 *    TC-QU-05  422 when reject+rework exceeds produced_qty
 *    TC-QU-06  nothing made: no rejects or rework can be recorded (10 Dec 2026)
 *    TC-QU-07  returns { action: 'created' } on a first save
 *    TC-QU-08  returns { action: 'updated' } when lines were saved before
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
// What the shift made and each job of it — the Shift Timeline's split, tested on its own
jest.mock('../../src/dashboard/timeline.service', () => ({ shiftParts: jest.fn() }));

const { mockDb, resetDb } = require('../helpers/mockDb');
const timeline = require('../../src/dashboard/timeline.service');
const quality = require('../../src/quality/quality.service');

/** The shift made `total` parts; `jobs` [{ component_id, parts }]; the rest with no job on record. */
function made({ total = 10, jobs = [], started = true, live = false } = {}) {
  const onJobs = jobs.reduce((n, j) => n + j.parts, 0);
  timeline.shiftParts.mockReset();
  timeline.shiftParts.mockResolvedValue({ started, live, total, without_job: total - onJobs, jobs });
}

beforeEach(() => { resetDb(); made(); });

// ─── helpers ────────────────────────────────────────────────────────────────

const MACHINE_ROW = {
  id: 23,
  machine_serial_no: 'M-001',
  image_url: '/img/m.png',
  operator_name: 'Ravi',
  component_id: 'C-99',
  part_name: 'Shaft',
  operation_number: 'OP-01',
  target_qty: 100,
  cycle_time_seconds: 60,
  multiplication_factor: 1
};

const SHIFT_ROW = {
  start_time: '08:00',
  end_time: '16:00',
  break_minutes: 30
};

function queueDashboard({
  produced = 10,
  runSeconds = 1800,
  reject = 0,
  rework = 0,
  rejectionReason = null,
  reworkReason = null,
  hourly = []
} = {}) {
  mockDb.queueResponse(
    { rows: [MACHINE_ROW] },                                  // machine
    { rows: [SHIFT_ROW] },                                    // shift
    { rows: hourly.length ? hourly : [{ hour_start: '2026-05-06T02:30:00Z', produced_qty: produced, run_seconds: runSeconds, idle_seconds: 0, cycle_time_seconds: 60, planned_seconds: 3600 }] }, // one observed shift query
    { rows: [{ id: 1, reject_qty: reject, rework_qty: rework, rejection_reason: rejectionReason, rework_reason: reworkReason }] }, // quality entries
    { rows: [] },                                             // reasons used lately
    { rows: [] }                                              // the components a line can be for
  );
}

const BASE_ARGS = { company_id: 4, machine_id: 23, shift_id: 5, date: '2026-05-06' };

// ─────────────────────────────────────────────────────────────────────────────
// getQualityDashboardService
// ─────────────────────────────────────────────────────────────────────────────

describe('getQualityDashboardService', () => {

  test('TC-QS-01 returns machine, production, oee, hourly', async () => {
    queueDashboard({ produced: 10, runSeconds: 1800, reject: 2, rework: 1 });

    const result = await quality.getQualityDashboardService(BASE_ARGS);

    expect(result).toHaveProperty('machine');
    expect(result).toHaveProperty('production');
    expect(result).toHaveProperty('oee');
    expect(result).toHaveProperty('hourly');
    expect(result.machine.machine_serial_no).toBe('M-001');
  });

  test('TC-QS-02 accepted = produced - reject - rework', async () => {
    queueDashboard({ produced: 10, reject: 2, rework: 1 });

    const { production } = await quality.getQualityDashboardService(BASE_ARGS);

    expect(production.produced).toBe(10);
    expect(production.reject).toBe(2);
    expect(production.rework).toBe(1);
    expect(production.accepted).toBe(7);   // 10 - 2 - 1
  });

  test('returns independently recorded rejection and rework reasons for the selected shift', async () => {
    queueDashboard({ reject: 2, rework: 1, rejectionReason: 'Diameter out of tolerance', reworkReason: 'Burr removal' });
    const result = await quality.getQualityDashboardService(BASE_ARGS);
    expect(result.quality_reasons).toEqual({ rejection: 'Diameter out of tolerance', rework: 'Burr removal' });
    // an older row holding both quantities reads as two lines
    expect(result.quality_lines).toEqual([
      { kind: 'REJECT', qty: 2, reason: 'Diameter out of tolerance', component_id: null, component_name: null },
      { kind: 'REWORK', qty: 1, reason: 'Burr removal', component_id: null, component_name: null }
    ]);
  });

  test('every reason line with its own quantity, in the order entered; the totals are their sum', async () => {
    mockDb.queueResponse(
      { rows: [MACHINE_ROW] }, { rows: [SHIFT_ROW] },
      { rows: [{ hour_start: '2026-05-06T02:30:00Z', produced_qty: 10, run_seconds: 1800, idle_seconds: 0, cycle_time_seconds: 60, planned_seconds: 3600 }] },
      { rows: [
        { id: 7, reject_qty: 2, rework_qty: 0, rejection_reason: 'Hole oversize', rework_reason: null },
        { id: 8, reject_qty: 1, rework_qty: 0, rejection_reason: '  Not   fit ', rework_reason: null },
        { id: 9, reject_qty: 0, rework_qty: 3, rejection_reason: null, rework_reason: 'Burr' },
        { id: 10, reject_qty: 0, rework_qty: 0, rejection_reason: 'nothing counted', rework_reason: null }
      ] },
      { rows: [
        { kind: 'REJECT', reason: 'Hole oversize', n: 9 }, { kind: 'REJECT', reason: 'hole oversize', n: 2 },
        { kind: 'REWORK', reason: 'Burr', n: 4 }, { kind: 'REJECT', reason: 'Not fit', n: 1 }
      ] });
    const result = await quality.getQualityDashboardService(BASE_ARGS);
    const none = { component_id: null, component_name: null };
    expect(result.quality_lines).toEqual([
      { kind: 'REJECT', qty: 2, reason: 'Hole oversize', ...none },
      { kind: 'REJECT', qty: 1, reason: 'Not fit', ...none },
      { kind: 'REWORK', qty: 3, reason: 'Burr', ...none }
    ]);
    expect(result.production).toMatchObject({ reject: 3, rework: 3, accepted: 4 });
    expect(result.quality_reasons).toEqual({ rejection: 'Hole oversize; Not fit', rework: 'Burr' });
    expect(result.reason_suggestions).toEqual({ rejection: ['Hole oversize', 'Not fit'], rework: ['Burr'] });
    const q = mockDb.calls().find(c => /reason, COUNT\(\*\)|SUM\(n\)/.test(c.text));
    expect(q.params).toEqual([4]);
    expect(q.text).toMatch(/JOIN machines m ON m\.id = q\.machine_id AND m\.company_id = \$1/);
  });

  test('TC-QS-03 accepted is clamped to 0 when reject+rework > produced', async () => {
    queueDashboard({ produced: 5, reject: 4, rework: 3 });   // 4+3 = 7 > 5

    const { production } = await quality.getQualityDashboardService(BASE_ARGS);

    expect(production.accepted).toBe(0);
  });

  test('TC-QS-04 quality_percent is unknown when produced = 0', async () => {
    queueDashboard({ produced: 0, runSeconds: 0, reject: 0, rework: 0 });

    const { production } = await quality.getQualityDashboardService(BASE_ARGS);

    expect(production.quality_percent).toBeNull();
    expect(production.produced).toBe(0);
  });

  test('TC-QS-05 OEE is unknown when no production was measured', async () => {
    queueDashboard({ produced: 0, runSeconds: 0 });

    const { oee } = await quality.getQualityDashboardService(BASE_ARGS);

    expect(oee.oee).toBeNull();
    expect(oee.availability).toBe(0);
  });

  test('TC-QS-06 GET never writes historical summaries', async () => {
    queueDashboard({ produced: 10, runSeconds: 1800 });

    await quality.getQualityDashboardService(BASE_ARGS);

    const calls = mockDb.calls();
    const upsertCall = calls.find(c => c.text.includes('oee_shift_summary'));
    expect(upsertCall).toBeUndefined();
    expect(calls).toHaveLength(6);
    expect(calls.every(c => /^\s*(SELECT|WITH)/.test(c.text))).toBe(true);
  });

  test('TC-QS-07 does NOT upsert oee_shift_summary when produced = 0', async () => {
    queueDashboard({ produced: 0, runSeconds: 0 });

    await quality.getQualityDashboardService(BASE_ARGS);

    const calls = mockDb.calls();
    const upsertCall = calls.find(c => c.text.includes('oee_shift_summary'));
    expect(upsertCall).toBeUndefined();
  });

  test('TC-QS-08 quality query uses COALESCE(shift_date, created_at::date)', async () => {
    queueDashboard({ produced: 5, reject: 1 });

    await quality.getQualityDashboardService(BASE_ARGS);

    const calls = mockDb.calls();
    const qualityCall = calls.find(c =>
      c.text.includes('quality_entries') && c.text.includes('reject_qty')
    );
    expect(qualityCall).toBeDefined();
    expect(qualityCall.text).toMatch(/COALESCE\(shift_date/i);
  });

  test('TC-QS-09 quality_percent reflects accepted/produced ratio', async () => {
    queueDashboard({ produced: 10, reject: 2, rework: 0 });

    const { production } = await quality.getQualityDashboardService(BASE_ARGS);

    // accepted = 8, produced = 10 → 80%
    expect(production.quality_percent).toBe(80);
  });

  test('TC-QS-10 machine target_qty is returned correctly', async () => {
    queueDashboard({ produced: 5 });

    const { production } = await quality.getQualityDashboardService(BASE_ARGS);

    expect(production.target_qty).toBe(100);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// upsertQualityEntryService
// ─────────────────────────────────────────────────────────────────────────────

const UPSERT_ARGS = {
  company_id: 4,
  machine_id: 23,
  shift_id: 5,
  date: '2026-05-06',
  reject_qty: 2,
  rework_qty: 0,
  user_id: 1
};

const LINES_ARGS = {
  company_id: 4, machine_id: 23, shift_id: 5, date: '2026-05-06', user_id: 1,
  lines: [
    { kind: 'REJECT', qty: 2, reason: 'Hole oversize' },
    { kind: 'REJECT', qty: 1, reason: 'Not fit' },
    { kind: 'REWORK', qty: 3, reason: 'Burr' }
  ]
};

/** What the shift made (read before the transaction), then BEGIN, the
 *  machine lock, the saved lines, then the writes and COMMIT (answered by
 *  the empty queue). */
function queueUpsert({ produced = 10, jobs = [], existing = [] } = {}) {
  made({ total: produced, jobs });
  mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }], rowCount: 1 }); // BEGIN + authorized machine lock
  mockDb.queueResponse({ rows: existing });                                // the lines saved before
}
const saved = (id, reject, rework, rejection_reason = null, rework_reason = null) =>
  ({ id, reject_qty: reject, rework_qty: rework, rejection_reason, rework_reason });
const insertOf = () => mockDb.calls().find(c => c.text.includes('INSERT INTO quality_entries'));
const deleteOf = () => mockDb.calls().find(c => c.text.includes('DELETE FROM quality_entries'));
/** The inserted lines as [reject, rework, rejection reason, rework reason]. */
const insertedLines = () => { const p = insertOf().params; return p[4].map((_, k) => [p[4][k], p[5][k], p[6][k], p[7][k]]); };

describe('upsertQualityEntryService', () => {

  test('each reason is saved as a line of its own, for this machine, shift, date and person', async () => {
    queueUpsert();
    const result = await quality.upsertQualityEntryService(LINES_ARGS);
    expect(insertedLines()).toEqual([[2, 0, 'Hole oversize', null], [1, 0, 'Not fit', null], [0, 3, null, 'Burr']]);
    expect(insertOf().params.slice(0, 4)).toEqual([23, 5, '2026-05-06', 1]);
    expect(deleteOf()).toBeUndefined();
    expect(result).toEqual({ action: 'created', reject: 3, rework: 3, lines: 3 });
  });

  test('a save replaces the lines saved before — what the dialog shows is what is kept', async () => {
    queueUpsert({ existing: [saved(55, 2, 1, 'Old', 'Old rework'), saved(56, 4, 0, 'Legacy duplicate')] });
    const result = await quality.upsertQualityEntryService(LINES_ARGS);
    expect(deleteOf().params).toEqual([[55, 56]]);
    expect(mockDb.calls().findIndex(c => c === deleteOf())).toBeLessThan(mockDb.calls().findIndex(c => c === insertOf()));
    expect(result.action).toBe('updated');
    expect(mockDb.calls().at(-1).text).toBe('COMMIT');
  });

  test('the saved lines are read under lock, by the shift date', async () => {
    queueUpsert();
    await quality.upsertQualityEntryService(LINES_ARGS);
    const lookup = mockDb.calls().find(c => /SELECT id, reject_qty/.test(c.text));
    expect(lookup.text).toMatch(/COALESCE\(shift_date, \(created_at AT TIME ZONE 'Asia\/Kolkata'\)::date\) = \$3::date/);
    expect(lookup.text).toMatch(/FOR UPDATE/);
    expect(lookup.params).toEqual([23, 5, '2026-05-06']);
  });

  test('the same reason typed twice is one line with both quantities', async () => {
    queueUpsert();
    await quality.upsertQualityEntryService({ ...LINES_ARGS, lines: [
      { kind: 'REJECT', qty: 2, reason: 'Hole oversize' }, { kind: 'REJECT', qty: '1', reason: ' hole  OVERSIZE ' },
      { kind: 'rework', qty: 1, reason: 'Hole oversize' }, { kind: 'REJECT', qty: 1, reason: 'Not fit' }
    ] });
    expect(insertedLines()).toEqual([[3, 0, 'Hole oversize', null], [0, 1, null, 'Hole oversize'], [1, 0, 'Not fit', null]]);
  });

  test('no lines clears the shift: the saved ones are removed, nothing inserted', async () => {
    queueUpsert({ existing: [saved(55, 2, 0, 'Old')] });
    const result = await quality.upsertQualityEntryService({ ...LINES_ARGS, lines: [] });
    expect(deleteOf().params).toEqual([[55]]);
    expect(insertOf()).toBeUndefined();
    expect(result).toEqual({ action: 'updated', reject: 0, rework: 0, lines: 0 });
  });

  test('the lines together may not exceed the parts made', async () => {
    queueUpsert({ produced: 5 });
    await expect(quality.upsertQualityEntryService(LINES_ARGS))
      .rejects.toMatchObject({ status: 422, code: 'QUALITY_OVER_MADE',
        message: 'Rejected (3) and rework (3) parts together are 6, but only 5 parts were made in this shift.' });
    expect(deleteOf()).toBeUndefined();
    expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
  });

  test.each([
    ['not a list', 'x', /must be a list/],
    ['an unknown type', [{ kind: 'SCRAP', qty: 1 }], /REJECT or REWORK/],
    ['a quantity of 0', [{ kind: 'REJECT', qty: 0, reason: 'x' }], /1 or more/],
    ['a part of a part', [{ kind: 'REJECT', qty: 1.5 }], /whole number/],
    ['a reason too long', [{ kind: 'REWORK', qty: 1, reason: 'x'.repeat(501) }], /500 characters/],
    ['a reason that is not text', [{ kind: 'REWORK', qty: 1, reason: { a: 1 } }], /500 characters/],
    ['a line that is not an object', [7], /type, a quantity and a reason/],
    ['too many lines of one kind', Array.from({ length: 31 }, () => ({ kind: 'REJECT', qty: 1 })), /At most 30 reject/]
  ])('%s is refused before connecting', async (_name, lines, message) => {
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, lines })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(message) });
    expect(mockDb.connect).not.toHaveBeenCalled();
  });

  describe('an older client sending one total of each', () => {
    test('saves independently trimmed reasons as up to two lines', async () => {
      queueUpsert();
      await quality.upsertQualityEntryService({ ...UPSERT_ARGS, rework_qty: 1, rejection_reason: '  Dimension failure  ', rework_reason: 'Deburr' });
      expect(insertedLines()).toEqual([[2, 0, 'Dimension failure', null], [0, 1, null, 'Deburr']]);
    });

    test('a reason left out keeps the saved lines when the total is unchanged', async () => {
      queueUpsert({ existing: [saved(55, 1, 0, 'Hole oversize'), saved(56, 1, 0, 'Not fit')] });
      await quality.upsertQualityEntryService(UPSERT_ARGS);             // reject 2, no reasons sent
      expect(insertedLines()).toEqual([[1, 0, 'Hole oversize', null], [1, 0, 'Not fit', null]]);
    });

    test('a reason left out with a new total keeps the saved reasons together', async () => {
      queueUpsert({ existing: [saved(55, 1, 0, 'Hole oversize'), saved(56, 1, 0, 'Not fit')] });
      await quality.upsertQualityEntryService({ ...UPSERT_ARGS, reject_qty: 5 });
      expect(insertedLines()).toEqual([[5, 0, 'Hole oversize; Not fit', null]]);
    });

    test('a blank reason clears it', async () => {
      queueUpsert({ existing: [saved(55, 2, 0, 'Old')] });
      await quality.upsertQualityEntryService({ ...UPSERT_ARGS, rejection_reason: '   ' });
      expect(insertedLines()).toEqual([[2, 0, null, null]]);
    });

    test.each([['rejection_reason', 'x'.repeat(501)], ['rework_reason', { name: 'Invalid' }], ['rejection_reason', 'null\u0000byte']])('rejects malformed %s before connecting', async (field, value) => {
      await expect(quality.upsertQualityEntryService({ ...UPSERT_ARGS, [field]: value })).rejects.toMatchObject({ status: 400 });
      expect(mockDb.connect).not.toHaveBeenCalled();
    });

    test('TC-QU-05 422 when reject+rework exceeds produced_qty', async () => {
      // produced = 5, reject = 4, rework = 3 → total 7 > 5
      made({ total: 5 });
      mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }], rowCount: 1 });
      await expect(
        quality.upsertQualityEntryService({ ...UPSERT_ARGS, reject_qty: 4, rework_qty: 3 })
      ).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/together are 7, but only 5 parts were made/) });
    });

    test('TC-QU-06 nothing made: no rejects can be recorded, and nothing is written', async () => {
      queueUpsert({ produced: 0 });
      await expect(quality.upsertQualityEntryService(UPSERT_ARGS)).rejects.toMatchObject({ status: 422,
        message: expect.stringMatching(/^No parts are recorded as made on this machine in this shift, so none can be rejected or reworked\./) });
      expect(insertOf()).toBeUndefined();
      expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
    });

    test('TC-QU-09 reject_qty = 0, rework_qty = 0 clears the shift', async () => {
      queueUpsert({ produced: 10, existing: [saved(55, 2, 0)] });
      const result = await quality.upsertQualityEntryService({ ...UPSERT_ARGS, reject_qty: 0, rework_qty: 0 });
      expect(result.action).toBe('updated');
      expect(insertOf()).toBeUndefined();
    });
  });

  test('TC-QU-03 stores shift_date on every line', async () => {
    queueUpsert();
    await quality.upsertQualityEntryService(LINES_ARGS);
    expect(insertOf().text).toMatch(/shift_date/);
    expect(insertOf().params).toContain('2026-05-06');
  });

  test('first saves hold the authorized machine lock until commit', async () => {
    queueUpsert();
    await quality.upsertQualityEntryService(UPSERT_ARGS);
    const calls = mockDb.calls();
    expect(calls[0].text).toBe('BEGIN');
    expect(calls[1].text).toMatch(/FROM machines WHERE id=\$1 AND company_id=\$2.*FOR UPDATE/);
    expect(calls[1].params).toEqual([23,4]);
    expect(calls.at(-1).text).toBe('COMMIT');
    expect((await mockDb.connect.mock.results[0].value).release).toHaveBeenCalledTimes(1);
  });

  test('an insert failure rolls back and releases the checked-out client — the old lines stay', async () => {
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }] }, { rows: [saved(55, 1, 0)] },
      { rows: [], rowCount: 1 }, new Error('injected write failure'));
    await expect(quality.upsertQualityEntryService(LINES_ARGS)).rejects.toThrow('injected write failure');
    expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
    expect((await mockDb.connect.mock.results[0].value).release).toHaveBeenCalledTimes(1);
  });

  test.each(['2026-02-31','2026-13-01','2026-05-06T00:00:00Z','06/05/2026'])('invalid calendar date %s is rejected before connecting', async date => {
    await expect(quality.upsertQualityEntryService({...UPSERT_ARGS,date})).rejects.toMatchObject({status:400});
    await expect(quality.getQualityDashboardService({...BASE_ARGS,date})).rejects.toMatchObject({status:400});
    expect(mockDb.connect).not.toHaveBeenCalled();
    expect(mockDb.calls()).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Components and the two dialogs (8 Dec 2026, the user: "Reject and Rework
// separate popups; in case 2 components run that time, select which
// component; the reason list shows the component name too")
// ─────────────────────────────────────────────────────────────────────────────

describe('which component a line is for', () => {
  const component = (id, part_name, part_number, operation_number, ran) => ({ id, part_name, part_number, operation_number, ran });

  test('the dashboard lists the components that ran in the shift first, then the machine\'s others', async () => {
    // the jobs of the shift: the gear housing made 6, the shaft 3, and 1 part with no job on record
    made({ total: 10, jobs: [{ component_id: 31, parts: 6 }, { component_id: 32, parts: 3 }] });
    mockDb.queueResponse(
      { rows: [MACHINE_ROW] }, { rows: [SHIFT_ROW] },
      { rows: [{ hour_start: '2026-05-06T02:30:00Z', produced_qty: 10, run_seconds: 1800, idle_seconds: 0, cycle_time_seconds: 60, planned_seconds: 3600 }] },
      { rows: [
        { id: 7, reject_qty: 2, rework_qty: 0, rejection_reason: 'Hole oversize', rework_reason: null, component_id: 31, component_name: 'Old name' },
        { id: 8, reject_qty: 1, rework_qty: 0, rejection_reason: 'Not fit', rework_reason: null, component_id: 99, component_name: 'Flange (deleted)' },
        { id: 9, reject_qty: 0, rework_qty: 1, rejection_reason: null, rework_reason: 'Burr', component_id: null, component_name: null }
      ] },
      { rows: [] },
      { rows: [component(31, 'Gear housing', '45-221', '20', true), component(32, '  ', 'SH-7', null, true),
               component(40, 'Cover', null, '10', false)] });
    const result = await quality.getQualityDashboardService(BASE_ARGS);
    expect(result.components).toEqual([
      { id: 31, name: 'Gear housing', part_number: '45-221', operation_number: '20', ran: true, made: 6 },
      { id: 32, name: 'SH-7', part_number: 'SH-7', operation_number: null, ran: true, made: 3 },
      // no job for it in the shift: what it made is not on record
      { id: 40, name: 'Cover', part_number: null, operation_number: '10', ran: false, made: null }
    ]);
    expect(result.made).toEqual({ started: true, live: false, total: 10, without_job: 1 });
    expect(timeline.shiftParts).toHaveBeenCalledWith({ machineId: 23, companyId: 4, shiftId: 5, date: '2026-05-06' });
    // a line says what its component is called now, or what it was called when saved
    expect(result.quality_lines).toEqual([
      { kind: 'REJECT', qty: 2, reason: 'Hole oversize', component_id: 31, component_name: 'Gear housing' },
      { kind: 'REJECT', qty: 1, reason: 'Not fit', component_id: 99, component_name: 'Flange (deleted)' },
      { kind: 'REWORK', qty: 1, reason: 'Burr', component_id: null, component_name: null }
    ]);
    expect(result.production).toMatchObject({ reject: 3, rework: 1 });

    const q = mockDb.calls().find(c => /WITH win AS/.test(c.text));
    expect(q.params).toEqual([4, 23, 5, '2026-05-06']);
    // the shift's own window, past midnight for a night shift, in plant time
    expect(q.text).toMatch(/CASE WHEN s\.start_time >= s\.end_time THEN \$4::date \+ INTERVAL '1 day' \+ s\.end_time/);
    expect(q.text).toMatch(/AT TIME ZONE 'Asia\/Kolkata'/);
    // the jobs that overlap it, on this machine of this company; an open job runs on
    expect(q.text).toMatch(/j\.company_id = \$1 AND j\.machine_id = \$2/);
    expect(q.text).toMatch(/j\.started_at < w\.w_to/);
    expect(q.text).toMatch(/j\.ended_at > w\.w_from OR \(j\.ended_at IS NULL AND j\.is_active\)/);
    // this company's components only: the machine's own, or one it ran
    expect(q.text).toMatch(/c\.company_id = \$1 AND \(c\.machine_id = \$2 OR r\.component_id IS NOT NULL\)/);
    expect(q.text).toMatch(/ORDER BY r\.first_at NULLS LAST/);
    expect(q.text).toMatch(/LIMIT 300/);
  });

  test('a line\'s component is saved with its name, checked against this machine first', async () => {
    queueUpsert();
    mockDb.queueResponse({ rows: [component(31, 'Gear housing', '45-221', '20', true), component(32, null, 'SH-7', null, true)] });
    await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT', lines: [
      { kind: 'REJECT', qty: 2, reason: 'Hole oversize', component_id: 31 },
      { kind: 'REJECT', qty: 1, reason: 'Hole oversize', component_id: '32' },
      { kind: 'REJECT', qty: 1, reason: 'Not fit', component_id: null }
    ] });
    const check = mockDb.calls().find(c => /c\.id = ANY\(\$5::int\[\]\)/.test(c.text));
    expect(check.params).toEqual([4, 23, 5, '2026-05-06', [31, 32]]);
    expect(check.text).not.toMatch(/LIMIT/);
    const p = insertOf().params;
    expect(insertOf().text).toMatch(/component_id, component_name/);
    // the same reason for two components stays two lines
    expect(p[4]).toEqual([2, 1, 1]);
    expect(p[8]).toEqual([31, 32, null]);
    expect(p[9]).toEqual(['Gear housing', 'SH-7', null]);
  });

  test('a component that is not this machine\'s is refused, and nothing is changed', async () => {
    queueUpsert({ existing: [saved(55, 2, 0, 'Old')] });
    mockDb.queueResponse({ rows: [] });                      // 77 is not among the machine's components
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT',
      lines: [{ kind: 'REJECT', qty: 1, reason: 'Burr', component_id: 77 }] }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/not one of this machine's components/) });
    expect(deleteOf()).toBeUndefined();
    expect(insertOf()).toBeUndefined();
    expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
  });

  test('the component a line was saved for stays allowed after it moved off the machine', async () => {
    queueUpsert({ existing: [{ ...saved(55, 2, 0, 'Old'), component_id: 88, component_name: 'Flange' }] });
    mockDb.queueResponse({ rows: [] });
    await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT',
      lines: [{ kind: 'REJECT', qty: 3, reason: 'Old', component_id: 88 }] });
    expect(insertOf().params[8]).toEqual([88]);
    expect(insertOf().params[9]).toEqual(['Flange']);
  });

  test.each([
    ['a component id that is not a number', [{ kind: 'REJECT', qty: 1, component_id: 'abc' }], /component is not valid/],
    ['a component id of 0', [{ kind: 'REJECT', qty: 1, component_id: 0 }], /component is not valid/],
    ['a component id with a fraction', [{ kind: 'REJECT', qty: 1, component_id: 3.5 }], /component is not valid/]
  ])('%s is refused before connecting', async (_name, lines, message) => {
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, lines })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(message) });
    expect(mockDb.connect).not.toHaveBeenCalled();
  });
});

describe('saving rejected and rework parts in their own dialogs', () => {
  const both = [saved(55, 2, 0, 'Hole oversize'), saved(56, 0, 3, null, 'Burr'), saved(57, 1, 4, 'Old', 'Old rework')];

  test('saving the rejected parts replaces only those; the rework is left as saved', async () => {
    queueUpsert({ existing: both });
    const result = await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'reject', lines: [
      { kind: 'REJECT', qty: 1, reason: 'Not fit' },
      // sent along for an older API; not changed here
      { kind: 'REWORK', qty: 9, reason: 'stale copy' }
    ] });
    expect(deleteOf().params).toEqual([[55]]);
    // the older row holding both kinds keeps its rework
    const clear = mockDb.calls().find(c => /^UPDATE quality_entries/.test(c.text));
    expect(clear.text).toMatch(/SET reject_qty = 0, rejection_reason = NULL WHERE id = ANY/);
    expect(clear.params).toEqual([[57]]);
    expect(insertedLines()).toEqual([[1, 0, 'Not fit', null]]);
    // the totals: the new rejects, and every rework part still saved (3 + 4)
    expect(result).toEqual({ action: 'updated', reject: 1, rework: 7, lines: 1 });
  });

  test('saving the rework parts leaves the rejected ones', async () => {
    queueUpsert({ existing: both });
    const result = await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REWORK',
      lines: [{ kind: 'REWORK', qty: 2, reason: 'Thread' }] });
    expect(deleteOf().params).toEqual([[56]]);
    const clear = mockDb.calls().find(c => /^UPDATE quality_entries/.test(c.text));
    expect(clear.text).toMatch(/SET rework_qty = 0, rework_reason = NULL/);
    expect(clear.params).toEqual([[57]]);
    expect(insertedLines()).toEqual([[0, 2, null, 'Thread']]);
    expect(result).toEqual({ action: 'updated', reject: 3, rework: 2, lines: 1 });
  });

  test('a first save of one kind is "created", even with the other kind on record', async () => {
    queueUpsert({ existing: [saved(56, 0, 3, null, 'Burr')] });
    const result = await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT',
      lines: [{ kind: 'REJECT', qty: 2, reason: 'Hole oversize' }] });
    expect(deleteOf()).toBeUndefined();
    expect(result).toEqual({ action: 'created', reject: 2, rework: 3, lines: 1 });
  });

  test('clearing one kind removes only its lines', async () => {
    queueUpsert({ existing: both });
    const result = await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT', lines: [] });
    expect(deleteOf().params).toEqual([[55]]);
    expect(insertOf()).toBeUndefined();
    expect(result).toEqual({ action: 'updated', reject: 0, rework: 7, lines: 0 });
  });

  test('the other kind\'s saved parts count against what the shift made', async () => {
    queueUpsert({ produced: 8, existing: [saved(56, 0, 6, null, 'Burr')] });
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT',
      lines: [{ kind: 'REJECT', qty: 3, reason: 'Hole oversize' }] }))
      .rejects.toMatchObject({ status: 422, message: 'Rejected (3) and rework (6) parts together are 9, but only 8 parts were made in this shift.' });
    expect(deleteOf()).toBeUndefined();
    expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
  });

  test.each([
    ['an unknown type', { kind: 'SCRAP', lines: [] }, /REJECT or REWORK/],
    ['a type with no lines', { kind: 'REJECT', lines: undefined }, /Send the reason lines/]
  ])('%s is refused before connecting', async (_name, args, message) => {
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, ...args })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(message) });
    expect(mockDb.connect).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The checks a save is held to (10 Dec 2026, the user: "for one component,
// only as many rejected and rework parts as it made — equal or below — each
// with its reason; and any other strong validation that is missing")
// ─────────────────────────────────────────────────────────────────────────────

describe('rejected and rework parts are parts that were made', () => {
  // the shift made 20: 12 by the gear housing's job, 8 by the shaft's
  const twoJobs = { produced: 20, jobs: [{ component_id: 31, parts: 12 }, { component_id: 32, parts: 8 }] };
  const choices = { rows: [{ id: 31, part_name: 'Gear housing', part_number: '45-221', operation_number: '20', ran: true },
                           { id: 32, part_name: 'Shaft', part_number: 'SH-7', operation_number: null, ran: true },
                           { id: 40, part_name: 'Cover', part_number: null, operation_number: null, ran: false }] };
  const line = (qty, component_id, reason = 'Hole oversize', kind = 'REJECT') => ({ kind, qty, reason, component_id });
  const save = lines => quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT', lines });

  test('a component may take as many as it made — equal is allowed', async () => {
    queueUpsert(twoJobs);
    mockDb.queueResponse(choices);
    await save([line(10, 31), line(2, 31, 'Not fit'), line(8, 32)]);
    expect(insertOf().params[4]).toEqual([10, 2, 8]);
  });

  test('one part more than a component made is refused with its name and figures, and nothing is written', async () => {
    queueUpsert({ ...twoJobs, existing: [{ ...saved(56, 0, 2, null, 'Burr'), component_id: 32, component_name: 'Shaft' }] });
    mockDb.queueResponse(choices);
    // 7 rejected + the 2 rework saved = 9 of the shaft's 8
    await expect(save([line(3, 31), line(7, 32)])).rejects.toMatchObject({
      status: 422, code: 'QUALITY_OVER_MADE',
      message: 'Shaft: 9 rejected and rework parts, but only 8 were made in this shift.',
      limit: { scope: 'component', component_id: 32, limit: 8, entered: 9 }
    });
    expect(deleteOf()).toBeUndefined();
    expect(insertOf()).toBeUndefined();
    expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
  });

  test('a shift still running says "so far"', async () => {
    queueUpsert(twoJobs);
    timeline.shiftParts.mockResolvedValue({ started: true, live: true, total: 20, without_job: 0,
      jobs: [{ component_id: 31, parts: 12 }, { component_id: 32, parts: 8 }] });
    mockDb.queueResponse(choices);
    await expect(save([line(13, 31)])).rejects.toMatchObject({
      message: 'Gear housing: 13 rejected and rework parts, but only 12 were made so far in this shift.' });
  });

  test('a component with no job in the shift takes only what was made with no job on record', async () => {
    // 20 made: 12 on the gear housing's job, 8 before any job was started
    queueUpsert({ produced: 20, jobs: [{ component_id: 31, parts: 12 }] });
    mockDb.queueResponse(choices);
    await save([line(8, 40)]);
    expect(insertOf().params[8]).toEqual([40]);

    resetDb();
    queueUpsert({ produced: 20, jobs: [{ component_id: 31, parts: 12 }] });
    mockDb.queueResponse(choices);
    await expect(save([line(9, 40)])).rejects.toMatchObject({ status: 422,
      message: 'Cover: no job was started for it in this shift. Only the 8 parts made with no job on record can be rejected or reworked for it — 9 entered.' });
  });

  test('when every part was made on a job, a component with none in the shift is refused', async () => {
    queueUpsert(twoJobs);
    mockDb.queueResponse(choices);
    await expect(save([line(1, 40)])).rejects.toMatchObject({ status: 422,
      message: 'Cover: no job was started for it in this shift, so no parts of it are on record. Choose the component that ran.',
      limit: { scope: 'no_job', component_ids: [40], limit: 0, entered: 1 } });
  });

  test('"not specified" counts toward the shift alone', async () => {
    queueUpsert(twoJobs);
    mockDb.queueResponse(choices);
    await save([line(12, 31), line(8, null)]);
    expect(insertOf().params[4]).toEqual([12, 8]);

    resetDb();
    queueUpsert(twoJobs);
    mockDb.queueResponse(choices);
    await expect(save([line(12, 31), line(9, null)])).rejects.toMatchObject({ status: 422,
      message: 'Rejected (21) and rework (0) parts together are 21, but only 20 parts were made in this shift.' });
  });

  test('a shift not started yet takes none, and says why', async () => {
    queueUpsert({ produced: 0 });
    timeline.shiftParts.mockResolvedValue({ started: false, live: false, total: 0, without_job: 0, jobs: [] });
    await expect(save([line(1, null)])).rejects.toMatchObject({ status: 422,
      message: 'This shift has not started yet: rejected and rework parts can be recorded once it has made parts.' });
  });

  test('a limit already broken does not stop the save that mends it — only one that makes it worse', async () => {
    // saved before these checks: 10 rejects of the shaft, which made 8
    const over = [{ ...saved(55, 10, 0, 'Old'), component_id: 32, component_name: 'Shaft' }];
    queueUpsert({ ...twoJobs, existing: over });
    mockDb.queueResponse(choices);
    await save([line(9, 32)]);                         // fewer: allowed, though still over
    expect(insertOf().params[4]).toEqual([9]);

    resetDb();
    queueUpsert({ ...twoJobs, existing: over });
    mockDb.queueResponse(choices);
    await expect(save([line(11, 32)])).rejects.toMatchObject({ status: 422, limit: { scope: 'component', component_id: 32 } });

    // the rework dialog is not held back by the rejects' old excess
    resetDb();
    queueUpsert({ ...twoJobs, existing: over });
    mockDb.queueResponse(choices);
    await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REWORK', lines: [line(2, 31, 'Burr', 'REWORK')] });
    expect(insertOf().params[5]).toEqual([2]);
  });

  test('clearing a kind is always allowed, even with nothing made', async () => {
    queueUpsert({ produced: 0, existing: [saved(55, 3, 0, 'Old')] });
    const result = await save([]);
    expect(result).toMatchObject({ action: 'updated', reject: 0 });
    expect(deleteOf().params).toEqual([[55]]);
  });

  test('the parts made could not be read: nothing is saved, and the person is told to try again', async () => {
    timeline.shiftParts.mockRejectedValue(new Error('canceling statement due to statement timeout'));
    await expect(save([line(1, null)])).rejects.toMatchObject({ status: 503,
      message: 'The parts made in this shift could not be checked just now. Try again in a minute.' });
    expect(mockDb.connect).not.toHaveBeenCalled();
  });

  test('a component known only by a nameless saved line is named from the machine\'s list', async () => {
    // a rework line saved for the cover without its name; now a reject for the bracket — neither had a job
    queueUpsert({ ...twoJobs, existing: [{ ...saved(56, 0, 1, null, 'Burr'), component_id: 40, component_name: null }] });
    mockDb.queueResponse({ rows: [{ id: 41, part_name: 'Bracket', part_number: null, operation_number: null, ran: false }] });
    mockDb.queueResponse({ rows: [choices.rows[2]] });                  // the cover, looked up for the message
    await expect(save([line(1, 41)])).rejects.toMatchObject({ status: 422,
      message: 'Cover, Bracket: no job was started for them in this shift, so no parts of them are on record. Choose the component that ran.' });
    expect(mockDb.calls().filter(c => /c\.id = ANY\(\$5::int\[\]\)/.test(c.text)).map(c => c.params[4])).toEqual([[41], [40]]);
  });
});

describe('every line has its reason', () => {
  test.each([
    ['no reason', { kind: 'REJECT', qty: 1 }, 'Rejected line 2: enter the reason for these parts.'],
    ['a blank reason', { kind: 'REJECT', qty: 1, reason: '   ' }, 'Rejected line 2: enter the reason for these parts.'],
    ['only a dash', { kind: 'REJECT', qty: 1, reason: '-' }, 'Rejected line 2: write the reason in words, e.g. "Hole oversize".'],
    ['only a number', { kind: 'REJECT', qty: 1, reason: '12' }, 'Rejected line 2: write the reason in words, e.g. "Hole oversize".']
  ])('%s is refused before connecting', async (_name, second, message) => {
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT',
      lines: [{ kind: 'REJECT', qty: 1, reason: 'Hole oversize' }, second] }))
      .rejects.toMatchObject({ status: 400, message });
    expect(mockDb.connect).not.toHaveBeenCalled();
  });

  test('a reason in any script, and a short code with a letter, are words', () => {
    const { reasonProblem } = quality._internal;
    expect(reasonProblem('துளை பெரியது')).toBeNull();
    expect(reasonProblem('NG')).toBeNull();
    expect(reasonProblem('R12')).toBeNull();
    expect(reasonProblem('A')).toMatch(/in words/);
  });

  test('the other kind\'s lines, sent along as saved, are not held to it', async () => {
    queueUpsert();
    await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REWORK', lines: [
      { kind: 'REJECT', qty: 2, reason: null }, { kind: 'REWORK', qty: 1, reason: 'Burr' }] });
    expect(insertedLines()).toEqual([[0, 1, null, 'Burr']]);
  });

  test('a pasted tab or line break in a reason is a space', async () => {
    queueUpsert();
    await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT',
      lines: [{ kind: 'REJECT', qty: 1, reason: 'Hole\toversize\r\non face' }] });
    expect(insertedLines()).toEqual([[1, 0, 'Hole oversize on face', null]]);
  });
});

describe('a save over lines someone else changed meanwhile', () => {
  const { kindVersion } = quality._internal;
  const rows = [saved(55, 2, 0, 'Hole oversize'), saved(56, 0, 3, null, 'Burr')];

  test('the page gets a version of each kind\'s lines; it changes when those lines change', async () => {
    queueDashboard({});
    const { versions } = await quality.getQualityDashboardService(BASE_ARGS);
    expect(versions).toEqual({ REJECT: expect.stringMatching(/^[0-9a-f]{16}$/), REWORK: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(kindVersion(rows, 'REJECT')).toBe(kindVersion([...rows].reverse(), 'REJECT'));
    expect(kindVersion(rows, 'REJECT')).not.toBe(kindVersion([saved(55, 3, 0, 'Hole oversize'), rows[1]], 'REJECT'));
    expect(kindVersion(rows, 'REJECT')).not.toBe(kindVersion([saved(57, 2, 0, 'Hole oversize'), rows[1]], 'REJECT'));
    // a change to the rework is not a change to the rejects
    expect(kindVersion(rows, 'REJECT')).toBe(kindVersion([rows[0], saved(56, 0, 9, null, 'Other')], 'REJECT'));
  });

  test('the lines the dialog opened on: saved', async () => {
    queueUpsert({ existing: rows });
    await quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT', version: kindVersion(rows, 'REJECT'),
      lines: [{ kind: 'REJECT', qty: 1, reason: 'Not fit' }] });
    expect(insertedLines()).toEqual([[1, 0, 'Not fit', null]]);
  });

  test('changed since: 409, nothing written', async () => {
    queueUpsert({ existing: rows });
    const opened = kindVersion([saved(54, 1, 0, 'Burr')], 'REJECT');
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT', version: opened,
      lines: [{ kind: 'REJECT', qty: 1, reason: 'Not fit' }] }))
      .rejects.toMatchObject({ status: 409, code: 'QUALITY_CHANGED',
        message: 'Someone else changed the rejected parts of this shift after you opened them. Load the latest, then make your change again.' });
    expect(deleteOf()).toBeUndefined();
    expect(insertOf()).toBeUndefined();
    expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
  });

  test('a version that is not one is a 400 before connecting', async () => {
    await expect(quality.upsertQualityEntryService({ ...LINES_ARGS, kind: 'REJECT', version: 'yesterday',
      lines: [{ kind: 'REJECT', qty: 1, reason: 'Not fit' }] })).rejects.toMatchObject({ status: 400 });
    expect(mockDb.connect).not.toHaveBeenCalled();
  });
});

describe('the dashboard without the parts made', () => {
  test('a failed read of what each component made still opens the page, with no limits to show', async () => {
    timeline.shiftParts.mockRejectedValue(new Error('telemetry read failed'));
    queueDashboard({ produced: 10 });
    const result = await quality.getQualityDashboardService(BASE_ARGS);
    expect(result.made).toBeNull();
    expect(result.production.produced).toBe(10);
  });
});
