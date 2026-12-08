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
 *    TC-QU-06  skips produce validation when produced = 0 (no production data yet)
 *    TC-QU-07  returns { action: 'created' } on a first save
 *    TC-QU-08  returns { action: 'updated' } when lines were saved before
 */

jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);

const { mockDb, resetDb } = require('../helpers/mockDb');
const quality = require('../../src/quality/quality.service');

beforeEach(() => resetDb());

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
    { rows: [] }                                              // reasons used lately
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
      { kind: 'REJECT', qty: 2, reason: 'Diameter out of tolerance' },
      { kind: 'REWORK', qty: 1, reason: 'Burr removal' }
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
    expect(result.quality_lines).toEqual([
      { kind: 'REJECT', qty: 2, reason: 'Hole oversize' },
      { kind: 'REJECT', qty: 1, reason: 'Not fit' },
      { kind: 'REWORK', qty: 3, reason: 'Burr' }
    ]);
    expect(result.production).toMatchObject({ reject: 3, rework: 3, accepted: 4 });
    expect(result.quality_reasons).toEqual({ rejection: 'Hole oversize; Not fit', rework: 'Burr' });
    expect(result.reason_suggestions).toEqual({ rejection: ['Hole oversize', 'Not fit'], rework: ['Burr'] });
    const q = mockDb.calls().at(-1);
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
    expect(calls).toHaveLength(5);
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

/** BEGIN, the machine lock, the shift's output, the saved lines, then the
 *  writes and COMMIT (answered by the empty queue). */
function queueUpsert({ produced = 10, existing = [] } = {}) {
  mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }], rowCount: 1 }); // BEGIN + authorized machine lock
  mockDb.queueResponse({ rows: [{ produced }] });                          // produced_qty validation query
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
      { kind: 'rework', qty: 1, reason: 'Hole oversize' }, { kind: 'REJECT', qty: 1 }
    ] });
    expect(insertedLines()).toEqual([[3, 0, 'Hole oversize', null], [0, 1, null, 'Hole oversize'], [1, 0, null, null]]);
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
      .rejects.toMatchObject({ status: 422, message: 'Reject (3) + Rework (3) cannot exceed produced quantity (5)' });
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
      mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }], rowCount: 1 }, { rows: [{ produced: 5 }] });
      await expect(
        quality.upsertQualityEntryService({ ...UPSERT_ARGS, reject_qty: 4, rework_qty: 3 })
      ).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/exceed/i) });
    });

    test('TC-QU-06 skips produce validation when produced = 0', async () => {
      queueUpsert({ produced: 0 });
      const result = await quality.upsertQualityEntryService(UPSERT_ARGS);
      expect(result.action).toBe('created');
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
    mockDb.queueResponse({ rows: [] }, { rows: [{ id: 23 }] }, { rows: [{ produced: 10 }] }, { rows: [saved(55, 1, 0)] },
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
