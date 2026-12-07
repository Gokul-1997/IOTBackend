const inputError = message => Object.assign(new Error(message), { status: message === 'Shift not found' ? 404 : 400 });
const pool = require('../db');

/* =====================================================
   HELPERS
===================================================== */

/** A value longer than its column (a limit set in the database, not here)
 *  is the user's to shorten, not a server fault. */
function tooLong(err) {
  if (err?.code === '22001') throw inputError('Shift code or name is too long');
  throw err;
}

/** Every screen names a shift by its name (7 Dec 2026), so it may not be blank. */
function shiftNameOf(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw inputError('Shift name is required');
  if (name.length > 50) throw inputError('Shift name must be at most 50 characters');
  return name;
}

function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function calculateDuration(startMin, endMin) {
  if (endMin > startMin) {
    return endMin - startMin;
  }
  // Night shift
  return (1440 - startMin) + endMin;
}

function validateShiftInput(start_time, end_time, breakMin) {
  const startMin = timeToMinutes(start_time);
  const endMin = timeToMinutes(end_time);

  const duration = calculateDuration(startMin, endMin);

  if (duration <= 0 || duration > 1440) {
    throw inputError('Invalid shift duration');
  }

  if (breakMin < 0) {
    throw inputError('Break minutes cannot be negative');
  }

  if (breakMin >= duration) {
    throw inputError('Break cannot be greater than or equal to shift duration');
  }

  return { startMin, endMin, duration };
}

async function validateOverlap(company_id, startMin, duration, ignoreId = null) {

  const existing = await pool.query(`
    SELECT id, start_time, end_time
    FROM shifts
    WHERE company_id = $1
      AND is_active = TRUE
      ${ignoreId ? 'AND id != $2' : ''}
  `, ignoreId ? [company_id, ignoreId] : [company_id]);

  const newStart = startMin;
  const newEnd = startMin + duration;

  for (const row of existing.rows) {

    const eStart = timeToMinutes(row.start_time);
    const eEnd = timeToMinutes(row.end_time);

    const eDuration = calculateDuration(eStart, eEnd);

    const oldStart = eStart;
    const oldEnd = eStart + eDuration;

    const overlap =
      newStart < oldEnd && newEnd > oldStart;

    if (overlap) {
      throw inputError('Shift overlaps with existing shift');
    }
  }
}

/* =====================================================
   GET SHIFTS
===================================================== */

exports.getShifts = async (req) => {

  const result = await pool.query(`
    SELECT
      id,
      shift_code,
      shift_name,
      start_time,
      end_time,
      break_minutes,
      is_active
    FROM shifts
    WHERE company_id = $1
    ORDER BY start_time
  `, [req.user.company_id]);

  return result.rows;
};

/* =====================================================
   CREATE SHIFT
===================================================== */

exports.createShift = async (req) => {

  const {
    shift_code,
    shift_name,
    start_time,
    end_time,
    break_minutes
  } = req.body;

  if (!shift_code || !start_time || !end_time) {
    throw inputError('Shift code, start time and end time are required');
  }
  const name = shiftNameOf(shift_name);

  const breakMin = Number(break_minutes || 0);

  const dup = await pool.query(
    `SELECT id FROM shifts WHERE company_id = $1 AND shift_code = $2`,
    [req.user.company_id, shift_code]
  );
  if (dup.rowCount > 0) throw inputError('A shift with this code already exists');

  const { startMin, duration } =
    validateShiftInput(start_time, end_time, breakMin);

  await validateOverlap(req.user.company_id, startMin, duration);

  const result = await pool.query(`
    INSERT INTO shifts
    (plant_id, company_id, shift_code, shift_name, start_time, end_time, break_minutes)
    VALUES (NULL,$1,$2,$3,$4,$5,$6)
    RETURNING id
  `, [
    req.user.company_id,
    shift_code,
    name,
    start_time,
    end_time,
    breakMin
  ]).catch(tooLong);

  const newShiftId = result.rows[0].id;

  await pool.query(`
    INSERT INTO machine_shift_config (plant_id, machine_id, shift_id)
    SELECT NULL, id, $1
    FROM machines
    WHERE company_id = $2
  `, [newShiftId, req.user.company_id]);

  return { message: 'Shift created successfully' };
};

/* =====================================================
   UPDATE SHIFT
===================================================== */

exports.updateShift = async (id, data, company_id) => {

  const existing = await pool.query(`
    SELECT * FROM shifts
    WHERE id = $1 AND company_id = $2
  `, [id, company_id]);

  if (!existing.rowCount) {
    throw inputError('Shift not found');
  }

  const current = existing.rows[0];

  if (data.shift_code && data.shift_code !== current.shift_code) {
    const dup = await pool.query(
      `SELECT id FROM shifts WHERE company_id = $1 AND shift_code = $2 AND id != $3`,
      [company_id, data.shift_code, id]
    );
    if (dup.rowCount > 0) throw inputError('A shift with this code already exists');
  }

  const start_time = data.start_time ?? current.start_time;
  const end_time = data.end_time ?? current.end_time;
  const breakMin = Number(data.break_minutes ?? current.break_minutes);

  const { startMin, duration } =
    validateShiftInput(start_time, end_time, breakMin);

  // Only re-check overlap when times actually changed — avoids false positives
  // when only shift_code / shift_name / break_minutes is being updated.
  const timesChanged = data.start_time !== undefined || data.end_time !== undefined;
  if (timesChanged) {
    await validateOverlap(company_id, startMin, duration, id);
  }

  const result = await pool.query(`
    UPDATE shifts
    SET shift_code = $1,
        shift_name = $2,
        start_time = $3,
        end_time = $4,
        break_minutes = $5
    WHERE id = $6 AND company_id = $7
    RETURNING *
  `, [
    data.shift_code ?? current.shift_code,
    // a shift saved before names were required keeps none until it is edited with one
    data.shift_name === undefined || data.shift_name === null ? current.shift_name : shiftNameOf(data.shift_name),
    start_time,
    end_time,
    breakMin,
    id,
    company_id
  ]).catch(tooLong);

  return result.rows[0];
};

/* =====================================================
   DELETE SHIFT
===================================================== */

exports.deleteShift = async (id, company_id) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT id FROM shifts WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, company_id]);
    if (!existing.rowCount) throw inputError('Shift not found');
    // Locking the parent also serializes concurrent FK references. Historical
    // rows are evidence, including nullable/cascading FKs; never erase them to
    // make a master-data deletion succeed. Discover optional energy tables too.
    const { rows: references } = await client.query(`SELECT
        quote_ident(n.nspname)||'.'||quote_ident(c.relname) AS relation,
        quote_ident(a.attname) AS column_name,c.relname AS table_name
      FROM pg_constraint fk JOIN pg_class c ON c.oid=fk.conrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=fk.conkey[1]
      WHERE fk.contype='f' AND fk.confrelid='shifts'::regclass
        AND array_length(fk.conkey,1)=1 AND c.relname NOT IN('shift_breaks','machine_shift_config')`);
    // Some legacy installations lack FK constraints on these summary tables.
    const tables = new Map(references.map(r => [r.table_name, r]));
    for (const table of ['oee_shift_summary','oee_hourly','production_hourly','quality_entries']) {
      if (!tables.has(table)) tables.set(table, {relation: table, column_name: 'shift_id'});
    }
    for (const ref of tables.values()) {
      const { rows: [result] } = await client.query(`SELECT EXISTS(SELECT 1 FROM ${ref.relation} WHERE ${ref.column_name}=$1) AS used`, [id]);
      if (result.used) throw Object.assign(new Error('This shift has recorded history. Deactivate it instead of deleting it.'), {status:409});
    }
    await client.query('DELETE FROM machine_shift_config WHERE shift_id=$1', [id]);
    await client.query('DELETE FROM shifts WHERE id=$1 AND company_id=$2', [id, company_id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23503') throw Object.assign(new Error('This shift is still in use. Deactivate it instead of deleting it.'), {status:409});
    throw error;
  } finally { client.release(); }
};

/* =====================================================
   TOGGLE SHIFT
===================================================== */

exports.toggleShift = async (req) => {

  const { id } = req.params;
  const { is_active } = req.body;

  await pool.query(`
    UPDATE shifts
    SET is_active = $1
    WHERE id = $2 AND company_id = $3
  `, [is_active, id, req.user.company_id]);

};
/* =====================================================
   BREAK WINDOWS (migration 028)

   When the breaks in a shift happen — "Tea Break 11:00–11:15" — for the
   machine page's shift timeline. break_minutes stays the planned-time
   total OEE uses; these do not change it.

   The whole list is saved at once: a shift has a handful of breaks, and
   replacing them together is the only way to check they do not overlap.
===================================================== */

const HHMM = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
const MAX_BREAKS = 10;
const hm = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
const breakError = (message, status = 400) => Object.assign(new Error(message), { status, expose: status === 503 });

/* Before 028 is applied the table does not exist; say so rather than 500. */
const NOT_SET_UP = 'Break times are not set up on this server yet (database update 028 is pending).';
const notSetUp = err => (err && err.code === '42P01') ? breakError(NOT_SET_UP, 503) : err;

async function ownShift(shiftId, companyId) {
  const id = Number(shiftId);
  if (!Number.isInteger(id) || id <= 0) throw breakError('Shift not found', 404);
  const { rows } = await pool.query(
    `SELECT id, start_time, end_time FROM shifts WHERE id = $1 AND company_id = $2`, [id, companyId]);
  if (!rows.length) throw breakError('Shift not found', 404);
  return rows[0];
}

/** Minutes from shift start, and length — a break after midnight in a night
 *  shift is later in the shift, not earlier in the day. */
function placeInShift(shift, start, end) {
  const s0  = hm(shift.start_time);
  const len = ((hm(shift.end_time) - s0 + 1440) % 1440) || 1440;
  const off = (hm(start) - s0 + 1440) % 1440;
  const dur = (hm(end) - hm(start) + 1440) % 1440;
  return { off, dur, len };
}

exports.getBreaks = async (shiftId, companyId) => {
  const shift = await ownShift(shiftId, companyId);
  let rows;
  try {
    ({ rows } = await pool.query(
      `SELECT id, break_name, to_char(start_time, 'HH24:MI') AS start_time, to_char(end_time, 'HH24:MI') AS end_time
         FROM shift_breaks WHERE shift_id = $1 AND company_id = $2`, [shift.id, companyId]));
  } catch (err) { throw notSetUp(err); }
  return rows
    .map(b => ({ ...b, ...placeInShift(shift, b.start_time, b.end_time) }))
    .sort((a, b) => a.off - b.off)
    .map(({ off, dur, len, ...b }) => ({ ...b, minutes: dur }));
};

exports.saveBreaks = async (shiftId, companyId, list) => {
  const shift = await ownShift(shiftId, companyId);
  if (!Array.isArray(list)) throw breakError('breaks must be a list');
  if (list.length > MAX_BREAKS) throw breakError(`A shift can have at most ${MAX_BREAKS} breaks`);

  const clean = list.map((b, i) => {
    const name = String(b?.break_name ?? '').trim();
    if (!name) throw breakError(`Break ${i + 1} needs a name`);
    if (name.length > 60) throw breakError(`"${name.slice(0, 20)}…" is longer than 60 characters`);
    if (!HHMM.test(String(b.start_time)) || !HHMM.test(String(b.end_time))) {
      throw breakError(`${name}: start and end must be times, like 11:00`);
    }
    const start = String(b.start_time).slice(0, 5), end = String(b.end_time).slice(0, 5);
    const { off, dur, len } = placeInShift(shift, start, end);
    if (dur === 0) throw breakError(`${name}: the end must be after the start`);
    if (off + dur > len) {
      const f = t => String(t).slice(0, 5);
      throw breakError(`${name} must fall inside the shift (${f(shift.start_time)}–${f(shift.end_time)})`);
    }
    return { name, start, end, off, dur };
  }).sort((a, b) => a.off - b.off);

  for (let i = 1; i < clean.length; i++) {
    if (clean[i].off < clean[i - 1].off + clean[i - 1].dur) {
      throw breakError(`${clean[i].name} overlaps ${clean[i - 1].name}`);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM shift_breaks WHERE shift_id = $1 AND company_id = $2`, [shift.id, companyId]);
    for (const b of clean) {
      await client.query(
        `INSERT INTO shift_breaks (company_id, shift_id, break_name, start_time, end_time)
         VALUES ($1, $2, $3, $4, $5)`, [companyId, shift.id, b.name, b.start, b.end]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw notSetUp(err);
  } finally {
    client.release();
  }
  return exports.getBreaks(shift.id, companyId);
};
