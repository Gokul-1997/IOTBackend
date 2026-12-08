const db = require('../db');
const { plantSql } = require('../lib/read-scope');
const { parseMachineId, resolveWindow } = require('./window');
const { jobRuns, jobFor } = require('./job-runs');

const HOUR_MS = 3600 * 1000;

function cycleTrend(rows) {
  return rows.map(row => {
    const produced = Number(row.produced);
    const run = row.run_seconds == null ? NaN : Number(row.run_seconds);
    return { hour_start: row.hour_start, produced: Number.isFinite(produced) && produced >= 0 ? produced : 0,
      // the hour's recorded running time, so a day's average is total run ÷ total parts, not a mean of hours
      run_seconds: Number.isFinite(run) && run >= 0 ? Math.round(run) : null,
      cycle_seconds: Number.isFinite(produced) && produced > 0 && Number.isFinite(run) && run >= 0
        ? Math.round(run / produced * 10) / 10 : null };
  });
}

/**
 * The standard cycle time of the job on the machine now — the same component
 * cycle time OEE's performance is measured against (oee.dashboard factorCtes).
 * Only for a window that includes now: an earlier day may have run another part.
 */
async function currentStandard(machineId, companyId, win) {
  const now = Date.now();
  if (!(Date.parse(win.from) <= now && now < Date.parse(win.to))) return null;
  const { rows } = await db.query(`SELECT EXTRACT(EPOCH FROM c.cycle_time)::float AS seconds,
      COALESCE(NULLIF(BTRIM(j.part_name), ''), c.part_name) AS part_name, c.part_number
    FROM machine_current_job j
    JOIN components c ON c.id = j.component_id AND c.company_id = $2
    WHERE j.machine_id = $1 AND j.company_id = $2 AND j.is_active = TRUE
    LIMIT 1`, [machineId, companyId]);
  const seconds = Number(rows[0]?.seconds);
  return Number.isFinite(seconds) && seconds > 0
    ? { seconds: Math.round(seconds * 10) / 10, part_name: rows[0].part_name || null, part_number: rows[0].part_number || null }
    : null;
}

/**
 * Each hour with the standard of the job that ran in it (8 Dec 2026): a
 * machine that ran two components in a day is measured against each one's
 * own cycle time, hour by hour, not against the one on it now. An hour two
 * jobs shared takes the one that ran longest in it.
 */
function withStandards(points, jobs) {
  return points.map(p => {
    const from = Date.parse(p.hour_start instanceof Date ? p.hour_start.toISOString() : p.hour_start);
    const job = Number.isFinite(from) ? jobFor(jobs, from, from + HOUR_MS) : null;
    return { ...p, standard_seconds: job?.standard_seconds ?? null,
      part_name: job?.part_name ?? null, part_number: job?.part_number ?? null };
  });
}

async function getCycleTime(machineId, companyId, query = {}) {
  const id = parseMachineId(machineId);
  if (!id) throw Object.assign(new Error('machine_id must be a positive integer'), { status: 400 });
  const owned = await db.query(`SELECT id, machine_serial_no FROM machines
    WHERE id = $1 AND company_id = $2 AND is_active${plantSql('id')}`, [id, companyId]);
  if (!owned.rows.length) return null;
  const win = await resolveWindow(companyId, query);
  const from = Date.parse(win.from);
  const upto = Math.min(Date.now(), Date.parse(win.to));
  const [result, standard, jobs] = await Promise.all([
    db.query(`SELECT p.hour_start,
        SUM(p.produced_qty)::float AS produced, SUM(p.run_seconds)::float AS run_seconds
      FROM production_hourly p
      JOIN machines m ON m.id = p.machine_id AND m.company_id = $1 AND m.is_active
      WHERE p.company_id = $1 AND p.machine_id = $4${plantSql('p.machine_id')}
        AND p.hour_start >= $2 AND p.hour_start < $3 AND p.hour_start <= NOW()
        ${win.shift ? 'AND p.shift_id = $5' : ''}
      GROUP BY p.hour_start ORDER BY p.hour_start`,
    [companyId, win.from, win.to, id, ...(win.shift ? [win.shift.id] : [])]),
    currentStandard(id, companyId, win),
    upto > from ? jobRuns(id, companyId, from, upto) : []
  ]);
  return { machine: owned.rows[0], date: win.day, shift_id: win.shift?.id ?? null,
    points: withStandards(cycleTrend(result.rows), jobs), standard,
    jobs: jobs.map(j => ({ from: j.from, to: j.to, open: j.open, part_name: j.part_name,
      part_number: j.part_number, operation_number: j.operation_number, standard_seconds: j.standard_seconds })),
    basis: 'Recorded running seconds divided by parts produced in each hour. Hours without parts have no cycle time.' };
}

exports.getCycleTime = getCycleTime;
exports.currentStandard = currentStandard;
exports.cycleTrend = cycleTrend;
exports.withStandards = withStandards;
exports.read = async (req, res) => {
  try {
    const data = await getCycleTime(req.params.machine_id, req.user.company_id, req.query);
    return data ? res.json({ status: 'success', data }) : res.status(404).json({ status: 'error', message: 'Machine not found' });
  } catch (error) {
    return res.status(error.status || 500).json({ status: 'error', message: error.status ? error.message : 'Unable to load cycle times' });
  }
};
