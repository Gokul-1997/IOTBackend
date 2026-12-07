/*
 * Every screen names a shift by its name, not its code (7 Dec 2026): the
 * name is required from now on, and a shift saved before that is called by
 * its code until someone gives it a name.
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
const { mockDb, resetDb } = require('../helpers/mockDb');
const service = require('../../src/shifts/shift.service');
const { shiftLabel, shiftLabelSql } = require('../../src/lib/shift-label');

beforeEach(() => resetDb());

describe('the label a screen shows', () => {
  test.each([
    [{ shift_code: 'S1', shift_name: 'Morning' }, 'Morning'],
    [{ shift_code: 'S1', shift_name: '  Morning  ' }, 'Morning'],
    [{ shift_code: 'S1', shift_name: '   ' }, 'S1'],
    [{ shift_code: 'S1', shift_name: null }, 'S1'],
    [{ shift_code: ' S1 ' }, 'S1'],
    [{ shift_code: '', shift_name: '' }, null],
    [null, null],
    [undefined, null]
  ])('%j is shown as %j', (shift, label) => {
    expect(shiftLabel(shift)).toBe(label);
  });

  test('SQL picks the same: the name, else the code', () => {
    expect(shiftLabelSql('s')).toBe("COALESCE(NULLIF(BTRIM(s.shift_name), ''), s.shift_code)");
    expect(shiftLabelSql()).toBe("COALESCE(NULLIF(BTRIM(s.shift_name), ''), s.shift_code)");
    expect(shiftLabelSql('shifts')).toBe("COALESCE(NULLIF(BTRIM(shifts.shift_name), ''), shifts.shift_code)");
  });
});

describe('adding a shift', () => {
  const req = body => ({ user: { company_id: 4 }, body: { shift_code: 'S1', start_time: '08:00', end_time: '16:00', break_minutes: 30, ...body } });

  test.each([undefined, null, '', '   ', 42])('a missing or blank name (%j) is refused before anything is saved', async shift_name => {
    await expect(service.createShift(req({ shift_name }))).rejects.toMatchObject({ status: 400, message: 'Shift name is required' });
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('a name over 50 characters is refused', async () => {
    await expect(service.createShift(req({ shift_name: 'x'.repeat(51) })))
      .rejects.toMatchObject({ status: 400, message: 'Shift name must be at most 50 characters' });
    expect(mockDb.calls()).toHaveLength(0);
  });

  test('the name is saved trimmed', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 }, { rows: [] }, { rows: [{ id: 9 }] });
    await service.createShift(req({ shift_name: '  Morning ' }));
    const insert = mockDb.calls().find(c => /INSERT INTO shifts/.test(c.text));
    expect(insert.params).toEqual([4, 'S1', 'Morning', '08:00', '16:00', 30]);
  });

  test('a value longer than the database allows is the user\'s to fix, not a server fault', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 }, { rows: [] }, Object.assign(new Error('value too long for type character varying(20)'), { code: '22001' }));
    await expect(service.createShift(req({ shift_name: 'Morning' })))
      .rejects.toMatchObject({ status: 400, message: 'Shift code or name is too long' });
  });
});

describe('editing a shift', () => {
  const current = { id: 7, company_id: 4, shift_code: 'S1', shift_name: null, start_time: '08:00:00', end_time: '16:00:00', break_minutes: 30 };
  const update = () => mockDb.calls().find(c => /UPDATE shifts/.test(c.text));

  test('blanking the name is refused', async () => {
    mockDb.queueResponse({ rows: [current], rowCount: 1 });
    await expect(service.updateShift(7, { shift_name: '  ' }, 4)).rejects.toMatchObject({ status: 400, message: 'Shift name is required' });
    expect(update()).toBeUndefined();
  });

  test('a change that leaves the name out keeps the one saved, even none from before names were required', async () => {
    mockDb.queueResponse({ rows: [current], rowCount: 1 }, { rows: [current] });
    await service.updateShift(7, { break_minutes: 45 }, 4);
    expect(update().params[1]).toBeNull();
  });

  test('a new name is saved trimmed', async () => {
    mockDb.queueResponse({ rows: [current], rowCount: 1 }, { rows: [current] });
    await service.updateShift(7, { shift_name: ' Night ' }, 4);
    expect(update().params[1]).toBe('Night');
  });
});
