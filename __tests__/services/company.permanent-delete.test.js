/*
 * S&T's "Delete permanently" on a company (1 Dec 2026, the user: "super admin
 * company delete not working — why?").
 *
 * It deleted the users, roles, permissions and plan, then the company row, and
 * the database refused: quality entries, machine photos, gateways, ingest gaps
 * and more still pointed at the rows being deleted. The delete now reads what
 * points at what from the database and removes the company's rows children
 * first, in one transaction.
 *
 * Verified against a local replica of the production schema (the 30 Oct
 * metadata snapshot: 71 tables, 205 keys, the program-gateway guard and
 * licence triggers, telemetry compressed by machine, the hourly continuous
 * aggregate), seeded with rows for two companies in every table, and again with
 * migrations 064–073 on top (energy delete triggers, compressed energy
 * readings) and with 300 000 telemetry and 200 000 hourly rows in each company:
 * every row of the deleted company went, the other company's row counts were
 * unchanged, nothing compressed was left decompressed, and a licence, an S&T
 * account or another company's row pointing in stopped it with nothing
 * deleted. These tests pin the decisions without a database.
 */
jest.mock('../../src/db', () => ({ connect: jest.fn(), query: jest.fn() }));
jest.mock('../../src/lib/auth-revision', () => ({ invalidateUsers: jest.fn(async () => {}) }));
jest.mock('../../src/files/local-storage', () => ({ remove: jest.fn(async () => {}) }));
jest.mock('../../src/utils/nodemailer', () => ({ sendEmail: jest.fn(async () => {}), sendBulkEmails: jest.fn() }));

const db = require('../../src/db');
const revision = require('../../src/lib/auth-revision');
const storage = require('../../src/files/local-storage');
const svc = require('../../src/companies/company.service');
const { ownRows, machineList, deleteError } = svc._internal;

const pgError = (code, extra = {}) => Object.assign(new Error(`pg ${code}`), { code, ...extra });
const table = (name, flags = {}) => ({ name, deletable: true, company: false, machine: false, storage_key: false, triggered: false, ...flags });
const key = (child, parent, child_cols, parent_cols, rule = 'a') => ({ child, parent, rule, child_cols, parent_cols, child_notnull: child_cols.map(() => false) });

/* A small company: users, a machine, its telemetry (a hypertable) and photos. */
const SCHEMA = {
  keys: [
    key('users', 'companies', ['company_id'], ['id'], 'c'),
    key('machines', 'companies', ['company_id'], ['id'], 'c'),
    key('media_assets', 'companies', ['company_id'], ['id']),
    key('quality_entries', 'users', ['entered_by'], ['id']),
    key('quality_entries', 'machines', ['machine_id'], ['id'], 'c'),
    key('telemetry_raw', 'machines', ['machine_id'], ['id'], 'c'),
    key('audit_logs', 'users', ['user_id'], ['id'], 'n')
  ],
  tables: [
    table('companies'),
    table('users', { company: true }),
    table('machines', { company: true }),
    table('media_assets', { company: true, storage_key: true }),
    table('quality_entries', { machine: true }),
    table('telemetry_raw', { company: true, machine: true }),
    table('audit_logs', { company: true })
  ],
  hyper: [{ name: 'telemetry_raw', compressed: true }],
  settings: [{ name: 'telemetry_raw', segmentby: ['machine_id'] }]
};

/** A transaction client that answers the delete's questions by what they ask. */
function client({ schema = SCHEMA, found = true, sntHere = false, sntAfter = 2, rows = () => true, fail = () => null,
                  machines = [51, 52], users = [10, 11], photos = ['company-5/images/machines/a.jpg'] } = {}) {
  let sntCounts = 0;
  const query = jest.fn(async (sql, params = []) => {
    const err = fail(sql, params);
    if (err) throw err;
    if (/FROM pg_constraint con/.test(sql)) return { rows: schema.keys };
    if (/has_table_privilege/.test(sql)) return { rows: schema.tables };
    if (/timescaledb_information\.hypertables/.test(sql)) {
      if (!schema.hyper) throw pgError('3F000');
      return { rows: schema.hyper };
    }
    if (/timescaledb_information\.compression_settings/.test(sql)) return { rows: schema.settings || [] };
    if (/FROM companies WHERE id = \$1 FOR UPDATE/.test(sql)) return { rows: found ? [{ id: params[0] }] : [] };
    if (/u\.company_id = \$1 AND r\.role_name = 'SNT_SUPER'/.test(sql)) return { rows: sntHere ? [{}] : [] };
    if (/SELECT COUNT\(\*\)::int AS n FROM user_roles/.test(sql)) return { rows: [{ n: sntCounts++ === 0 ? 2 : sntAfter }] };
    if (/SELECT id FROM users WHERE company_id/.test(sql)) return { rows: users.map(id => ({ id })) };
    if (/SELECT storage_key FROM media_assets/.test(sql)) return { rows: photos.map(storage_key => ({ storage_key })) };
    if (/SELECT id FROM machines WHERE company_id/.test(sql)) return { rows: machines.map(id => ({ id })) };
    if (/^SELECT 1 FROM/.test(sql)) return { rows: rows(sql) ? [{}] : [] };
    if (/^DELETE FROM/.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const c = { query, release: jest.fn() };
  c.sql = () => query.mock.calls.map(([sql]) => sql);
  c.params = pattern => query.mock.calls.filter(([sql]) => pattern.test(sql)).map(([, params]) => params);
  db.connect.mockResolvedValue(c);
  return c;
}

beforeEach(() => jest.clearAllMocks());

describe('which rows are this company’s', () => {
  const ctx = { schema: { tables: new Map(SCHEMA.tables.map(t => [t.name, t])) }, machines: [51, 52] };

  test('a table with a company_id: this company’s or none — never another company’s', () => {
    expect(ownRows(ctx, 'users')).toBe('("users"."company_id" = $1 OR "users"."company_id" IS NULL) AND ');
  });
  test('a table with only a machine: the company’s machines, read once at the start', () => {
    expect(ownRows(ctx, 'quality_entries')).toBe('("quality_entries"."machine_id" IS NULL OR "quality_entries"."machine_id" IN (51, 52)) AND ');
    expect(machineList([])).toBe('(NULL)');                                   // no machines: matches nothing
    expect(machineList([7, NaN, 1.5, 8])).toBe('(7, 8)');
  });
  test('the company row itself, and a table with neither', () => {
    expect(ownRows(ctx, 'companies')).toBe('"companies"."id" = $1 AND ');
    expect(ownRows(ctx, 'user_roles')).toBe('');
  });
});

describe('what the person is told', () => {
  test('a row still pointing in names the table; a rule, a lock, the time limit say so; nothing was deleted', () => {
    expect(deleteError(pgError('23503', { table: 'quality_entries' }), 5)).toEqual({ status: 409, code: 'COMPANY_DELETE_REFUSED',
      message: 'The company cannot be deleted: rows in quality entries still point at its records. Nothing was deleted.' });
    expect(deleteError(pgError('23514'), 5).message).toBe('The company cannot be deleted: a database rule on another table stopped it. Nothing was deleted.');
    expect(deleteError(pgError('53400'), 5).message).toMatch(/compressed machine history is too large/);
    expect(deleteError(pgError('55P03'), 5)).toMatchObject({ status: 409, code: 'COMPANY_BUSY' });
    // a 5xx reaches the person only when exposed (error.middleware); this one says what to do
    expect(deleteError(pgError('57014'), 5)).toMatchObject({ status: 503, expose: true, code: 'COMPANY_DELETE_SLOW' });
  });
  test('a refusal of its own passes as it is; anything else stays a server error', () => {
    const refusal = { status: 404, message: 'Company not found' };
    expect(deleteError(refusal, 5)).toBe(refusal);
    const unknown = pgError('XX000');
    expect(deleteError(unknown, 5)).toBe(unknown);
  });
});

describe('permanentDelete', () => {
  test('an id that is not one is a 400 before the database is asked', async () => {
    await expect(svc.permanentDelete('5; DROP TABLE users')).rejects.toEqual({ status: 400, message: 'Company id is not valid' });
    await expect(svc.permanentDelete(0)).rejects.toMatchObject({ status: 400 });
    expect(db.connect).not.toHaveBeenCalled();
  });

  test('a company that is not there is a 404, and the transaction is rolled back', async () => {
    const c = client({ found: false });
    await expect(svc.permanentDelete(5)).rejects.toEqual({ status: 404, message: 'Company not found' });
    expect(c.sql()).toContain('ROLLBACK');
    expect(c.sql()).not.toContain('COMMIT');
    expect(c.release).toHaveBeenCalled();
  });

  test('the company of an S&T super admin cannot be deleted', async () => {
    const c = client({ sntHere: true });
    await expect(svc.permanentDelete(5)).rejects.toEqual({ status: 409, code: 'COMPANY_DELETE_REFUSED',
      message: 'This company holds an S&T super admin account, so it cannot be deleted.' });
    expect(c.sql().some(s => /^DELETE/.test(s))).toBe(false);
  });

  test('a licence (ON DELETE RESTRICT) stops it before anything is deleted, with the reason', async () => {
    const schema = { ...SCHEMA, keys: [...SCHEMA.keys, key('deployment_licenses', 'companies', ['company_id'], ['id'], 'r')],
      tables: [...SCHEMA.tables, table('deployment_licenses', { company: true })] };
    const c = client({ schema, rows: sql => /FROM "deployment_licenses"/.test(sql) });
    await expect(svc.permanentDelete(5)).rejects.toEqual({ status: 409, code: 'COMPANY_DELETE_REFUSED',
      message: 'This company has an on-premise licence. Revoke the licence before deleting the company.' });
    expect(c.sql().some(s => /^DELETE/.test(s))).toBe(false);
    expect(c.sql()).toContain('ROLLBACK');
  });

  test('compressed machine history goes machine by machine on the column it is compressed by; the decompression limit is lifted only then', async () => {
    const c = client();
    await svc.permanentDelete(5);
    const sql = c.sql();
    const lifted = sql.indexOf('SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction = 0');
    const restored = sql.indexOf('SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction TO DEFAULT');
    const perMachine = sql.map((s, i) => [s, i]).filter(([s]) => s === 'DELETE FROM "telemetry_raw" WHERE "telemetry_raw"."machine_id" = $1');
    expect(c.params(/^DELETE FROM "telemetry_raw"/)).toEqual([[51], [52]]);
    expect(lifted).toBeGreaterThan(-1);
    expect(perMachine.every(([, i]) => i > lifted && i < restored)).toBe(true);
    // never matched by company or through a join, which would decompress the whole table
    expect(sql.filter(s => /FROM "telemetry_raw"/.test(s) && !/"telemetry_raw"\."machine_id" = \$1$/.test(s))).toEqual([]);
    expect(sql[sql.length - 1]).toBe('COMMIT');
  });

  test('a compressed table whose columns are not known keeps the limit: a whole-table decompression is refused, not done', async () => {
    const c = client({ schema: { ...SCHEMA, settings: undefined } });
    c.query.mockImplementationOnce(async () => ({ rows: SCHEMA.keys }))
      .mockImplementationOnce(async () => ({ rows: SCHEMA.tables }))
      .mockImplementationOnce(async () => ({ rows: SCHEMA.hyper }))
      .mockImplementationOnce(async () => { throw pgError('42703'); });          // compression settings unreadable
    await svc.permanentDelete(5);
    const sql = c.sql();
    expect(sql).not.toContain('SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction = 0');
    expect(sql).toContain('DELETE FROM "telemetry_raw" WHERE "telemetry_raw"."company_id" = $1');
  });

  test('without TimescaleDB every table is a plain table', async () => {
    const c = client({ schema: { ...SCHEMA, hyper: undefined } });
    await svc.permanentDelete(5);
    expect(c.sql().some(s => /timescaledb\.max_tuples/.test(s))).toBe(false);
    expect(c.sql()).toContain('DELETE FROM "telemetry_raw" WHERE "telemetry_raw"."company_id" = $1');
  });

  test('a table refused because its turn came too early is undone to its savepoint and tried again after the rest', async () => {
    let refusals = 1;
    const c = client({ fail: sql => (/^DELETE FROM "machines"/.test(sql) && refusals-- > 0 ? pgError('23514') : null) });
    await svc.permanentDelete(5);
    const sql = c.sql();
    expect(sql).toContain('ROLLBACK TO SAVEPOINT company_delete_step');
    expect(sql.filter(s => /^DELETE FROM "machines"/.test(s)).length).toBeGreaterThan(1);
    expect(sql[sql.length - 1]).toBe('COMMIT');
  });

  test('a row of another company still pointing in stops it, the table named, nothing deleted', async () => {
    const c = client({ fail: sql => (/^DELETE FROM "users"/.test(sql) ? pgError('23503', { table: 'quality_entries' }) : null) });
    await expect(svc.permanentDelete(5)).rejects.toEqual({ status: 409, code: 'COMPANY_DELETE_REFUSED',
      message: 'The company cannot be deleted: rows in quality entries still point at its records. Nothing was deleted.' });
    expect(c.sql()).not.toContain('COMMIT');
    expect(c.sql()[c.sql().length - 1]).toBe('ROLLBACK');
    expect(revision.invalidateUsers).not.toHaveBeenCalled();
    expect(storage.remove).not.toHaveBeenCalled();
  });

  test('if an S&T account would go with it (a key’s own CASCADE), nothing is deleted', async () => {
    const c = client({ sntAfter: 1 });
    await expect(svc.permanentDelete(5)).rejects.toMatchObject({ status: 409,
      message: 'Deleting this company would remove an S&T super admin account, so nothing was deleted.' });
    expect(c.sql()).not.toContain('COMMIT');
  });

  test('after the commit its people are signed out and its machine photos leave storage', async () => {
    const c = client({ photos: ['company-5/images/machines/a.jpg', 'bad-key'] });
    await svc.permanentDelete(5);
    expect(c.sql()).toContain('COMMIT');
    expect(revision.invalidateUsers).toHaveBeenCalledWith([10, 11]);
    expect(storage.remove.mock.calls).toEqual([['company-5/images/machines', 'a.jpg']]);
    expect(c.release).toHaveBeenCalled();
  });
});
