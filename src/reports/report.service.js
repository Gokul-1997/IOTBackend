const db = require('../db');
const { plantSql, sharedEntityPlantSql } = require('../lib/read-scope');
const { shiftDateWindow, shiftStartDay } = require('../dashboard/production-window');
const energyStore = require('../dashboard/energy-store');
const { shiftLabelSql } = require('../lib/shift-label');
const { shiftOperatorJoin } = require('./shift-operator');

/* ─── helpers ─── */

function secToHHMM(sec) {
  sec = Number(sec || 0);
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  return `${h}:${m}`;
}

/* ─── the operator a row names: one rule for every report (operator-map.js) ─── */
const { OPERATOR_CTE } = require('./operator-map');
const { machineOrder } = require('../lib/machine-order');
const qualityShiftDate = (alias) => `COALESCE(${alias}.shift_date, (${alias}.created_at AT TIME ZONE 'Asia/Kolkata')::date)`;

/* ─────────────────────────────────────────────────────────
   DROPDOWNS
───────────────────────────────────────────────────────── */

exports.getMachines = async (company_id) => {
  const { rows } = await db.query(
    `SELECT id, machine_serial_no AS name
     FROM machines
     WHERE company_id = $1 AND is_active = TRUE${plantSql('id')}
     ORDER BY ${machineOrder('machine_serial_no')}`,
    [company_id]
  );
  return rows;
};

exports.getShifts = async (company_id) => {
  const { rows } = await db.query(
    // the shift's name in the filter, as every screen shows it (7 Dec 2026)
    `SELECT id, ${shiftLabelSql('shifts')} AS name
     FROM shifts
     WHERE company_id = $1 AND is_active = TRUE${sharedEntityPlantSql('shifts')}
     ORDER BY start_time`,
    [company_id]
  );
  return rows;
};

exports.getOperators = async (company_id, machine_id) => {
  const params = [company_id];
  const machineFilter = machine_id
    ? `AND oma.machine_id = $${params.push(machine_id)}`
    : '';

  const { rows } = await db.query(
    `SELECT DISTINCT o.id, o.operator_name AS name
     FROM operators o
     JOIN operator_machine_assignments oma ON oma.operator_id = o.id AND oma.company_id = $1
     JOIN machines m ON m.id = oma.machine_id AND m.company_id = $1${plantSql('m.id')}
     WHERE o.company_id = $1
     ${machineFilter}
     ORDER BY o.operator_name`,
    params
  );
  return rows;
};

/* ─────────────────────────────────────────────────────────
   PRODUCTION REPORT  (JSON)
───────────────────────────────────────────────────────── */

exports.productionData = async (company_id, date_from, date_to, machine_id, shift_id, operator_id) => {
  const canonicalEnergy = await energyStore.enabled(company_id);
  const params = [company_id, date_from, date_to];
  const conds  = [];

  if (machine_id)  { params.push(machine_id);  conds.push(`p.machine_id       = $${params.length}`); }
  if (shift_id)    { params.push(shift_id);    conds.push(`p.shift_id         = $${params.length}`); }
  if (operator_id) { params.push(operator_id); conds.push(`op.operator_id     = $${params.length}`); }

  const extra = conds.length ? 'AND ' + conds.join(' AND ') : '';
  const asOf = `$${params.push(new Date().toISOString())}::timestamptz`;

  const { rows } = await db.query(`
    WITH report_clock AS (SELECT ${asOf} AS as_of)
    SELECT
      ${canonicalEnergy ? 'p.machine_id, p.shift_id, p.hour_start,' : ''}
      m.machine_serial_no                                                        AS machine,
      COALESCE(op.operator_name, '--')                                           AS operator,
      COALESCE(${shiftLabelSql('s')}, '--')                                      AS shift,
      jobs.part_name,
      jobs.operation_number,
      CASE WHEN ROW_NUMBER() OVER (PARTITION BY p.machine_id, p.shift_id, work.shift_date ORDER BY p.hour_start) = 1
           THEN defects.rejections END AS rejections,
      CASE WHEN ROW_NUMBER() OVER (PARTITION BY p.machine_id, p.shift_id, work.shift_date ORDER BY p.hour_start) = 1
           THEN defects.reworks END AS reworks,
      TO_CHAR(p.hour_start AT TIME ZONE 'Asia/Kolkata', 'DD-Mon HH24:MI')       AS hour,
      p.run_seconds,
      p.idle_seconds,
      COALESCE(p.manual_seconds, 0)                                              AS manual_seconds,
      GREATEST(0, 3600 - p.run_seconds - p.idle_seconds)                        AS off_seconds,
      p.produced_qty,
      ROUND(COALESCE(p.energy_kwh, 0)::numeric, 3)                              AS energy_kwh
    FROM production_hourly p
    JOIN machines m ON m.id = p.machine_id
    CROSS JOIN report_clock clock
    LEFT JOIN shifts   s    ON s.id = p.shift_id AND s.company_id = $1
    CROSS JOIN LATERAL (SELECT ${shiftStartDay('p', 's')} AS shift_date) work
    CROSS JOIN LATERAL (
      SELECT GREATEST(p.hour_start, (work.shift_date + s.start_time) AT TIME ZONE 'Asia/Kolkata') AS time_start,
             LEAST(p.hour_start + INTERVAL '1 hour', clock.as_of,
                   ((work.shift_date + CASE WHEN s.start_time >= s.end_time THEN 1 ELSE 0 END) + s.end_time)
                     AT TIME ZONE 'Asia/Kolkata') AS time_end
    ) bucket
    ${shiftOperatorJoin('p.machine_id', 'p.shift_id', 'work.shift_date')}
    LEFT JOIN LATERAL (
      SELECT CASE WHEN COUNT(detail.part_name) > 0
                  THEN STRING_AGG(COALESCE(detail.part_name, '—'), ', ' ORDER BY detail.part_name, detail.operation_number)
             END AS part_name,
             CASE WHEN COUNT(detail.operation_number) > 0
                  THEN STRING_AGG(COALESCE(detail.operation_number, '—'), ', ' ORDER BY detail.part_name, detail.operation_number)
             END AS operation_number
      FROM (
        SELECT DISTINCT COALESCE(NULLIF(BTRIM(j.part_name), ''), NULLIF(BTRIM(c.part_name), ''), c.part_number) AS part_name,
               NULLIF(BTRIM(c.operation_number), '') AS operation_number
        FROM machine_current_job j
        LEFT JOIN components c ON c.id = j.component_id AND c.company_id = $1
        WHERE j.company_id = $1 AND j.machine_id = p.machine_id
          AND bucket.time_end > bucket.time_start
          AND j.started_at < bucket.time_end
          AND (j.ended_at > bucket.time_start OR (j.ended_at IS NULL AND j.is_active))
      ) detail
      WHERE detail.part_name IS NOT NULL OR detail.operation_number IS NOT NULL
    ) jobs ON TRUE
    LEFT JOIN LATERAL (
      SELECT SUM(q.reject_qty)::int AS rejections, SUM(q.rework_qty)::int AS reworks
      FROM quality_entries q
      WHERE q.machine_id = p.machine_id AND q.shift_id = p.shift_id
        AND (q.shift_date = work.shift_date OR (q.shift_date IS NULL AND ${qualityShiftDate('q')} = work.shift_date))
    ) defects ON TRUE
    WHERE m.company_id = $1 AND p.company_id = $1${plantSql('m.id')}${sharedEntityPlantSql('s')}
      /* Bound the rollup scan before resolving each shift's start date.
         Include the first partial clock hour, but never future buckets. */
      AND p.hour_start >= ($2::date::timestamp AT TIME ZONE 'Asia/Kolkata') - INTERVAL '1 hour'
      AND p.hour_start < LEAST((($3::date + 2)::timestamp AT TIME ZONE 'Asia/Kolkata'), clock.as_of)
      AND (
        (s.start_time IS NULL
          AND p.hour_start >= $2::date::timestamp AT TIME ZONE 'Asia/Kolkata'
          AND p.hour_start < ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
        OR (
          s.start_time IS NOT NULL
          AND p.hour_start + INTERVAL '1 hour' > ($2::date + s.start_time) AT TIME ZONE 'Asia/Kolkata'
          AND p.hour_start < (
                CASE WHEN s.start_time >= s.end_time
                     THEN ($3::date + INTERVAL '1 day' + s.end_time)
                     ELSE ($3::date + s.end_time)
                END
              ) AT TIME ZONE 'Asia/Kolkata'
          /* A preloaded 20:00 bucket must not show a 20:30 shift at 20:15.
             This also holds when the selected range starts before today. */
          AND (
            ((clock.as_of AT TIME ZONE 'Asia/Kolkata')::date + s.start_time) AT TIME ZONE 'Asia/Kolkata' <= clock.as_of
            OR p.hour_start + INTERVAL '1 hour' <=
              ((clock.as_of AT TIME ZONE 'Asia/Kolkata')::date + s.start_time) AT TIME ZONE 'Asia/Kolkata'
          )
        )
      )
      ${extra}
    ORDER BY ${machineOrder('m.machine_serial_no')}, p.hour_start
  `, params);

  const energyCoverage = canonicalEnergy
    ? await energyStore.attachReportEnergy(company_id, rows, { date_from, date_to, machine_id, shift_id })
    : null;
  const measuredRows = rows.filter(r => r.energy_kwh != null);
  const totalParts  = rows.reduce((a, r) => a + Number(r.produced_qty || 0), 0);
  const totalRunSec = rows.reduce((a, r) => a + Number(r.run_seconds   || 0), 0);
  const totalEnergy = rows.reduce((a, r) => a + Number(r.energy_kwh    || 0), 0);
  const totalSec    = rows.reduce((a, r) => a + Number(r.run_seconds || 0) + Number(r.idle_seconds || 0), 0);
  const efficiency  = totalSec > 0 ? ((totalRunSec / totalSec) * 100).toFixed(1) : '0.0';

  return {
    rows: rows.map(r => ({
      ...Object.fromEntries(Object.entries(r).filter(([key]) =>
        !canonicalEnergy || !['machine_id', 'shift_id', 'hour_start'].includes(key))),
      run_time:   secToHHMM(r.run_seconds),
      idle_time:  secToHHMM(r.idle_seconds),
      setup_time: secToHHMM(r.manual_seconds),
      off_time:   secToHHMM(r.off_seconds),
    })),
    summary: {
      total_parts:    totalParts,
      run_hours:      (totalRunSec / 3600).toFixed(2),
      total_energy:   canonicalEnergy && !measuredRows.length ? null : totalEnergy.toFixed(2),
      efficiency_pct: efficiency,
      ...(canonicalEnergy && { energy_coverage: energyCoverage || {
        rows: rows.length, rows_with_energy: measuredRows.length,
        accepted_intervals: rows.reduce((n, r) => n + Number(r.accepted_intervals || 0), 0),
        rejected_intervals: rows.reduce((n, r) => n + Number(r.rejected_intervals || 0), 0),
        energy_complete: rows.length > 0 && rows.every(r => r.energy_complete === true)
      } })
    }
  };
};

/** One row per recorded quality line. The recorder and assigned operator are separate fields. */
exports.qualityData = async (company_id, date_from, date_to, machine_id, shift_id, operator_id) => {
  const params = [company_id, date_from, date_to];
  const filters = [];
  if (machine_id) filters.push(`q.machine_id = $${params.push(machine_id)}`);
  if (shift_id) filters.push(`q.shift_id = $${params.push(shift_id)}`);
  if (operator_id) filters.push(`op.operator_id = $${params.push(operator_id)}`);

  const { rows } = await db.query(`
    SELECT work.shift_date::text AS date, m.machine_serial_no AS machine, ${shiftLabelSql('s')} AS shift,
           op.operator_name AS operator, u.username AS recorded_by,
           COALESCE(NULLIF(BTRIM(q.component_name), ''), NULLIF(BTRIM(c.part_name), ''), c.part_number) AS part_name,
           c.operation_number, COALESCE(q.reject_qty, 0) AS rejections, COALESCE(q.rework_qty, 0) AS reworks,
           q.rejection_reason, q.rework_reason
    FROM quality_entries q
    JOIN machines m ON m.id = q.machine_id AND m.company_id = $1
    JOIN shifts s ON s.id = q.shift_id AND s.company_id = $1
    LEFT JOIN components c ON c.id = q.component_id AND c.company_id = $1
    LEFT JOIN users u ON u.id = q.entered_by AND u.company_id = $1
    CROSS JOIN LATERAL (SELECT ${qualityShiftDate('q')} AS shift_date) work
    ${shiftOperatorJoin('q.machine_id', 'q.shift_id', 'work.shift_date')}
    WHERE (q.shift_date BETWEEN $2::date AND $3::date
        OR (q.shift_date IS NULL AND work.shift_date BETWEEN $2::date AND $3::date))
      AND (q.reject_qty > 0 OR q.rework_qty > 0)${plantSql('m.id')}${sharedEntityPlantSql('s')}
      ${filters.length ? 'AND ' + filters.join(' AND ') : ''}
    ORDER BY work.shift_date DESC, ${machineOrder('m.machine_serial_no')}, q.shift_id, q.id
  `, params);
  return {
    rows,
    summary: {
      rejections: rows.reduce((total, row) => total + Number(row.rejections), 0),
      reworks: rows.reduce((total, row) => total + Number(row.reworks), 0)
    }
  };
};

/* ─────────────────────────────────────────────────────────
   OEE HOURLY REPORT  (JSON)
───────────────────────────────────────────────────────── */

exports.oeeHourlyData = async (company_id, date_from, date_to, machine_id, shift_id, operator_id) => {
  const params = [company_id, date_from, date_to];
  const conds  = [];

  if (machine_id)  { params.push(machine_id);  conds.push(`o.machine_id   = $${params.length}`); }
  if (shift_id)    { params.push(shift_id);    conds.push(`o.shift_id     = $${params.length}`); }
  if (operator_id) { params.push(operator_id); conds.push(`op.operator_id = $${params.length}`); }

  const extra = conds.length ? 'AND ' + conds.join(' AND ') : '';
  const asOf = `$${params.push(new Date().toISOString())}::timestamptz`;

  const { rows } = await db.query(`
    WITH ${OPERATOR_CTE}, report_clock AS (SELECT ${asOf} AS as_of)
    SELECT
      m.machine_serial_no                                                         AS machine,
      COALESCE(op.operator_name, '--')                                            AS operator,
      TO_CHAR(o.hour_start AT TIME ZONE 'Asia/Kolkata', 'DD-Mon HH24:MI')        AS hour,
      ROUND(o.availability::numeric, 2)                                           AS availability,
      ROUND(o.performance::numeric,  2)                                           AS performance,
      ROUND(o.quality::numeric,      2)                                           AS quality,
      ROUND(o.oee::numeric,          2)                                           AS oee
    FROM oee_hourly o
    JOIN machines m ON m.id = o.machine_id AND m.is_active = TRUE
    CROSS JOIN report_clock clock
    LEFT JOIN shifts s ON s.id = o.shift_id AND s.company_id = $1
    LEFT JOIN op_map op ON op.machine_id = o.machine_id
    WHERE m.company_id = $1${plantSql('m.id')}${sharedEntityPlantSql('s')}
      /* Historical OEE rows predate company_id; keep NULL legacy owners,
         while refusing any explicit owner that differs from the machine. */
      AND (o.company_id IS NULL OR o.company_id = $1)
      AND ${shiftDateWindow('o', 's', { asOf: 'clock.as_of' })}
      ${extra}
    ORDER BY ${machineOrder('m.machine_serial_no')}, o.hour_start
  `, params);

  const avg = (field) => rows.length
    ? (rows.reduce((a, r) => a + Number(r[field] || 0), 0) / rows.length).toFixed(1)
    : '0.0';

  return {
    rows,
    summary: {
      avg_availability: avg('availability'),
      avg_performance:  avg('performance'),
      avg_quality:      avg('quality'),
      avg_oee:          avg('oee')
    }
  };
};

/* ─────────────────────────────────────────────────────────
   SHIFT OEE REPORT  (JSON)
───────────────────────────────────────────────────────── */

exports.shiftOeeData = async (company_id, date_from, date_to, machine_id, shift_id, operator_id) => {
  const params = [company_id, date_from, date_to];
  const conds  = [];

  if (machine_id)  { params.push(machine_id);  conds.push(`o.machine_id   = $${params.length}`); }
  if (shift_id)    { params.push(shift_id);    conds.push(`o.shift_id     = $${params.length}`); }
  if (operator_id) { params.push(operator_id); conds.push(`op.operator_id = $${params.length}`); }

  const extra = conds.length ? 'AND ' + conds.join(' AND ') : '';

  const { rows } = await db.query(`
    WITH ${OPERATOR_CTE}
    SELECT
      m.machine_serial_no                        AS machine,
      COALESCE(op.operator_name, '--')           AS operator,
      ${shiftLabelSql('s')}                      AS shift,
      TO_CHAR(o.shift_date, 'DD-Mon-YYYY')       AS date,
      ROUND(o.availability::numeric, 2)          AS availability,
      ROUND(o.performance::numeric,  2)          AS performance,
      ROUND(o.quality::numeric,      2)          AS quality,
      ROUND(o.oee::numeric,          2)          AS oee
    FROM oee_shift_summary o
    JOIN machines m ON m.id = o.machine_id AND m.is_active = TRUE
    JOIN shifts   s ON s.id = o.shift_id AND s.company_id = $1
    LEFT JOIN op_map op ON op.machine_id = o.machine_id
    WHERE m.company_id = $1${plantSql('m.id')}${sharedEntityPlantSql('s')}
      AND o.shift_date BETWEEN $2::date AND $3::date
      AND (CASE WHEN s.start_time >= s.end_time
          THEN (o.shift_date + INTERVAL '1 day' + s.end_time)
          ELSE (o.shift_date + s.end_time) END) AT TIME ZONE 'Asia/Kolkata' <= NOW()
      ${extra}
    ORDER BY o.shift_date DESC, s.shift_code, ${machineOrder('m.machine_serial_no')}
  `, params);

  const avg = (field) => rows.length
    ? (rows.reduce((a, r) => a + Number(r[field] || 0), 0) / rows.length).toFixed(1)
    : '0.0';

  return {
    rows,
    summary: {
      avg_availability: avg('availability'),
      avg_performance:  avg('performance'),
      avg_quality:      avg('quality'),
      avg_oee:          avg('oee')
    }
  };
};

/* ─────────────────────────────────────────────────────────────
   Files — the Excel / CSV of a report

   One file for the screen's report: its dates, machine, shift and operator,
   the columns chosen and the order sorted. Downloaded when it is small;
   built in the background and emailed when it is large (report.mailer.js).
───────────────────────────────────────────────────────────── */

const { createExcel }       = require('./excel.util');
const { toCsv }             = require('../utils/export.util');
const { createPdf }         = require('./pdf.util');
const { resolveColumns, shapeRows, sortRows, assertType } = require('./report.columns');

const REPORT_NAMES = {
  'production': 'Production Report',
  'quality': 'Quality Report',
  'oee-hourly': 'Hourly OEE Report',
  'shift-oee':  'Shift OEE Report'
};
exports.REPORT_NAMES = REPORT_NAMES;

const CONTENT_TYPES = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv:  'text/csv; charset=utf-8',
  pdf: 'application/pdf'
};
exports.CONTENT_TYPES = CONTENT_TYPES;

/** The dataset behind each report type — the same queries the screen uses. */
async function fetchRows(type, company_id, f) {
  const args = [company_id, f.date_from, f.date_to, f.machine_id || null, f.shift_id || null, f.operator_id || null];
  if (type === 'production') return exports.productionData(...args);
  if (type === 'quality') return exports.qualityData(...args);
  if (type === 'oee-hourly') return exports.oeeHourlyData(...args);
  return exports.shiftOeeData(...args);
}

/** The report's rows, as the screen reads them. */
exports.reportRows = async (type, company_id, filters) => (await fetchRows(type, company_id, filters)).rows;

/**
 * The report as a file. `rows`: already read (a download measured first);
 * otherwise read here — in the background, for a report too long to read
 * while the person waits. (The Excel download used to be the first day only,
 * every machine and every column, whatever the screen showed.)
 */
exports.buildFile = async ({ company_id, type, format = 'xlsx', filters, columns, sort, dir, rows = null }) => {
  assertType(type);
  if (!CONTENT_TYPES[format]) throw Object.assign(new Error('format must be xlsx, csv or pdf'), { status: 400 });
  const cols = resolveColumns(type, columns);
  const data = rows || await exports.reportRows(type, company_id, filters);
  const shaped = shapeRows(sortRows(data, type, sort, dir), cols);
  const labels = cols.map(c => c.label);
  const body = format === 'csv'
    ? toCsv(shaped, labels)
    : format === 'pdf'
      ? await createPdf(REPORT_NAMES[type], shaped, labels, {
        subtitle: `${filters.date_from} to ${filters.date_to} | Company ${company_id}` +
          ['machine_id', 'shift_id', 'operator_id'].filter(k => filters[k]).map(k => ` | ${k.replace('_id', '')} ID ${filters[k]}`).join('')
      })
      : await createExcel(REPORT_NAMES[type].slice(0, 31), shaped, labels);
  return {
    body, rows: data.length, columnLabels: labels, contentType: CONTENT_TYPES[format],
    filename: `${type}_${filters.date_from}_to_${filters.date_to}.${format}`
  };
};
