/**
 * Phase 2 · Screen 5 — Alarm Dashboard & Reports.
 *
 * Every figure here is bounded by a date range. machine_alarms grows with
 * every fault on every machine, so a query without a started_at predicate
 * is one that gets slower every week until it stops returning — the same
 * failure the factory dashboard hit against telemetry.
 *
 * Duration is measured to ended_at, not resolved_at: an alarm ends when
 * the machine stops reporting it, and is resolved when a person says they
 * dealt with it. Measuring to resolved_at would report how long someone
 * took to click a button, which is a different question and not the one
 * the screen asks.
 */

const pool = require('../db');
const { plantSql } = require('../lib/read-scope');
const { parsePart, when } = require('./parts');
const { machineOrder } = require('../lib/machine-order');
const { tableQuery } = require('../lib/table-query');
const { shiftLabelSql, shiftLabelGroupedSql } = require('../lib/shift-label');

/* The severities the screen groups by. Anything a controller sends that is
   not CRITICAL is reported as Normal rather than silently dropped — an
   alarm missing from the count is worse than one in the wrong bucket. */
const CRITICAL = 'CRITICAL';

function httpError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/**
 * Resolve the reporting window.
 *
 * Defaults to the last 7 days rather than all time: an unbounded default
 * is the query nobody notices is slow until there is a year of data behind
 * it, and by then it is the dashboard that is broken, not the query.
 */
function resolveRange({ from, to }) {
  const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;

  if (from && !isDate(from)) throw httpError('from must be a date in YYYY-MM-DD form', 400);
  if (to   && !isDate(to))   throw httpError('to must be a date in YYYY-MM-DD form', 400);

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const endDay = to || today;
  const startDay = from || new Date(Date.parse(`${endDay}T00:00:00Z`) - 6 * 86400000).toISOString().slice(0, 10);
  const end = `${endDay} 23:59:59.999+05:30`;
  const start = `${startDay} 00:00:00+05:30`;

  if (start && end && new Date(start) > new Date(end)) {
    throw httpError('from must not be after to', 400);
  }
  return { start, end };
}

function parseId(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw httpError(`${label} must be a positive integer`, 400);
  return n;
}

/**
 * The WHERE shared by every query on this screen, plus its parameters.
 *
 * Built once and handed to each query with its own parameter array, so no
 * query is ever given a parameter it does not reference — the fault that
 * takes an endpoint down with "bind message supplies N parameters".
 */
function buildFilter({ companyId, machineId, shiftId, alarmType, alarmCode, severity, search, start, end }) {
  const params = [companyId];
  let sql = `WHERE a.company_id = $1${plantSql('a.machine_id')}`;

  const add = (clause, value) => { params.push(value); sql += ` AND ${clause.replace('?', `$${params.length}`)}`; };

  if (start)     add('a.started_at >= ?::timestamptz', start);
  if (end)       add('a.started_at <= ?::timestamptz', end);
  if (machineId) add('a.machine_id = ?', machineId);
  if (shiftId)   add('a.shift_id = ?', shiftId);
  if (alarmType) add('a.alarm_type = ?', alarmType);
  if (alarmCode) add('a.alarm_code = ?', alarmCode);
  if (severity)  add('UPPER(a.severity) = ?', String(severity).toUpperCase());
  if (search) {
    params.push(`%${search}%`);
    const i = params.length;
    sql += ` AND (a.alarm_type ILIKE $${i} OR a.alarm_code ILIKE $${i}` +
           ` OR a.message ILIKE $${i} OR m.machine_serial_no ILIKE $${i})`;
  }

  return { sql, params };
}

/*
 * Clicking a KPI card narrows the Alarm Details table to the alarms behind
 * that card. Only the table (and its export): the cards and charts keep the
 * whole picture, so clicking "Critical" does not zero the "Normal" card the
 * user is comparing it with. Each clause is the card's own definition in
 * kpis() below, so the table's total always equals the number on the card.
 */
const SHOW_CLAUSES = {
  critical: `UPPER(a.severity) = '${CRITICAL}'`,
  normal:   `UPPER(a.severity) <> '${CRITICAL}'`,
  open:     `a.ended_at IS NULL`
};

function narrow(filter, show) {
  if (show === undefined || show === null || show === '' || show === 'all') return filter;
  const clause = SHOW_CLAUSES[String(show).toLowerCase()];
  if (!clause) throw httpError(`show must be one of all, ${Object.keys(SHOW_CLAUSES).join(', ')}`, 400);
  return { sql: `${filter.sql} AND ${clause}`, params: filter.params };
}

/** Total, critical, normal, open, and the longest single alarm. */
async function kpis(filter) {
  const { rows: [r] } = await pool.query(
    `SELECT
       COUNT(*)::int                                                        AS total,
       COUNT(*) FILTER (WHERE UPPER(a.severity) = '${CRITICAL}')::int       AS critical,
       COUNT(*) FILTER (WHERE UPPER(a.severity) <> '${CRITICAL}')::int      AS normal,
       COUNT(*) FILTER (WHERE a.ended_at IS NULL)::int                      AS open,
       -- an alarm still open is measured to now, otherwise the longest
       -- outage on the floor is invisible until someone closes it
       COALESCE(MAX(EXTRACT(EPOCH FROM (COALESCE(a.ended_at, NOW()) - a.started_at)))::int, 0)
                                                                            AS max_duration_seconds,
       COALESCE(AVG(EXTRACT(EPOCH FROM (a.ended_at - a.started_at)))
                  FILTER (WHERE a.ended_at IS NOT NULL)::int, 0)            AS avg_duration_seconds
     FROM machine_alarms a
     LEFT JOIN machines m ON m.id = a.machine_id
     ${filter.sql}`,
    filter.params
  );
  return r;
}

async function byMachine(filter) {
  const { rows } = await pool.query(
    `SELECT COALESCE(m.machine_serial_no, 'Unknown') AS machine_serial_no,
            a.machine_id,
            COUNT(*)::int                                                   AS total,
            COUNT(*) FILTER (WHERE UPPER(a.severity) = '${CRITICAL}')::int  AS critical
       FROM machine_alarms a
       LEFT JOIN machines m ON m.id = a.machine_id
       ${filter.sql}
      GROUP BY m.machine_serial_no, a.machine_id
      ORDER BY total DESC, ${machineOrder('m.machine_serial_no')}
      LIMIT 5  -- the chart is "Top 5 Alarms By Machine"
    `,
    filter.params
  );
  return rows;
}

async function byShift(filter) {
  const { rows } = await pool.query(
    `SELECT COALESCE(${shiftLabelGroupedSql('s')}, 'Unassigned') AS shift_name, a.shift_id,
            COUNT(*)::int                                                   AS total,
            COUNT(*) FILTER (WHERE UPPER(a.severity) = '${CRITICAL}')::int  AS critical
       FROM machine_alarms a
       LEFT JOIN machines m ON m.id = a.machine_id
       LEFT JOIN shifts   s ON s.id = a.shift_id
       ${filter.sql}
      GROUP BY s.shift_name, a.shift_id
      ORDER BY total DESC`,
    filter.params
  );
  return rows;
}

async function bySeverity(filter) {
  const { rows: [r] } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE UPPER(a.severity) = '${CRITICAL}')::int  AS critical,
       COUNT(*) FILTER (WHERE UPPER(a.severity) <> '${CRITICAL}')::int AS normal
     FROM machine_alarms a
     LEFT JOIN machines m ON m.id = a.machine_id
     ${filter.sql}`,
    filter.params
  );
  return r;
}

/** Each machine_alarms row is one alarm occurrence, not one telemetry poll.
 * Keep the denominator across every matching occurrence. The tail is an
 * explicit Other bucket so a chart with many codes still finishes at 100%. */
function paretoRows(rows) {
  const sorted = rows.map(r => ({ ...r, total: Number(r.total) || 0 }))
    .filter(r => r.total > 0)
    .sort((a, b) => Number(Boolean(a.is_other)) - Number(Boolean(b.is_other)) || b.total - a.total ||
      String(a.alarm_type || '').localeCompare(String(b.alarm_type || '')) || String(a.alarm_code || '').localeCompare(String(b.alarm_code || '')));
  const total = sorted.reduce((n, r) => n + r.total, 0);
  let cumulative = 0;
  return sorted.map(r => {
    cumulative += r.total;
    return { ...r, share_pct: Math.round(r.total / total * 1000) / 10,
      cumulative_pct: Math.round(cumulative / total * 1000) / 10 };
  });
}

async function pareto(filter) {
  const { rows } = await pool.query(
    `WITH grouped AS (
       SELECT NULLIF(BTRIM(a.alarm_code), '') AS alarm_code,
              COALESCE(NULLIF(BTRIM(a.alarm_type), ''), 'Unspecified') AS alarm_type,
              CASE WHEN NULLIF(BTRIM(a.alarm_code), '') IS NULL THEN COALESCE(NULLIF(BTRIM(a.message), ''), 'Alarm without code') END AS uncoded_message,
              MIN(NULLIF(BTRIM(a.message), '')) AS message, COUNT(*)::bigint AS total
         FROM machine_alarms a
         LEFT JOIN machines m ON m.id = a.machine_id
         ${filter.sql}
        GROUP BY 1, 2, 3
     ), ranked AS (
       SELECT *, ROW_NUMBER() OVER (ORDER BY total DESC, alarm_type, alarm_code NULLS LAST, uncoded_message NULLS LAST) AS rank
         FROM grouped
     )
     SELECT alarm_code, alarm_type, message, total, FALSE AS is_other FROM ranked WHERE rank <= 20
     UNION ALL
     SELECT NULL, 'Other alarms', NULL, SUM(total)::bigint, TRUE FROM ranked WHERE rank > 20 HAVING COUNT(*) > 0`,
    filter.params
  );
  return paretoRows(rows);
}

/**
 * Daily trend across the window.
 *
 * generate_series supplies the days, so a quiet day is a zero on the chart
 * rather than a missing point that makes the line jump straight from
 * Tuesday to Thursday.
 *
 * The selection is counted per plant-time day first and only then laid on
 * the days. Joining every alarm to the days on its date (and testing it
 * against the selection) read the whole alarm table — every company's,
 * every year's — once per request, and grew slower every week.
 */
async function trend(filter, { start, end }) {
  const params = [...filter.params, start, end];
  const s = `$${params.length - 1}`;
  const e = `$${params.length}`;

  const { rows } = await pool.query(
    `WITH days AS (
       SELECT generate_series(
                COALESCE(${s}::timestamptz, NOW() - INTERVAL '7 days')::date,
                COALESCE(${e}::timestamptz, NOW())::date,
                INTERVAL '1 day')::date AS day
     ),
     hits AS (
       SELECT (a.started_at AT TIME ZONE 'Asia/Kolkata')::date              AS day,
              COUNT(*)::int                                                 AS total,
              COUNT(*) FILTER (WHERE UPPER(a.severity) = '${CRITICAL}')::int AS critical
         FROM machine_alarms a
         LEFT JOIN machines m ON m.id = a.machine_id
         ${filter.sql}
        GROUP BY 1
     )
     SELECT d.day,
            COALESCE(h.total, 0)::int    AS total,
            COALESCE(h.critical, 0)::int AS critical
       FROM days d
       LEFT JOIN hits h ON h.day = d.day
      ORDER BY d.day`,
    params
  );
  return rows;
}

/**
 * The alarm table.
 *
 * Ordered by (started_at, id): many alarms can share a timestamp when a
 * machine faults, and pagination without a total order repeats rows across
 * page boundaries.
 */
/** The single longest alarm in the selection, named on the Max Duration tile. */
async function longest(filter) {
  const { rows } = await pool.query(
    `SELECT a.message, a.alarm_code, COALESCE(m.machine_serial_no, 'Unknown') AS machine_serial_no
       FROM machine_alarms a
       LEFT JOIN machines m ON m.id = a.machine_id
       ${filter.sql}
      ORDER BY (COALESCE(a.ended_at, NOW()) - a.started_at) DESC, a.id DESC
      LIMIT 1`,
    filter.params
  );
  return rows[0] || null;
}

/** Alarms hour by hour over one IST day — the design's "Alarms Trend (By Hour)". Counted first, then laid on the hours, as trend(). */
async function hourlyTrend(filter, day) {
  const params = [...filter.params, day];
  const d = `$${params.length}`;
  const { rows } = await pool.query(
    `WITH hours AS (SELECT generate_series(0, 23) AS h),
     hits AS (
       SELECT EXTRACT(HOUR FROM a.started_at AT TIME ZONE 'Asia/Kolkata')::int  AS h,
              COUNT(*)::int                                                 AS total,
              COUNT(*) FILTER (WHERE UPPER(a.severity) = '${CRITICAL}')::int AS critical
         FROM machine_alarms a
         LEFT JOIN machines m ON m.id = a.machine_id
         ${filter.sql}
          AND (a.started_at AT TIME ZONE 'Asia/Kolkata')::date = ${d}::date
        GROUP BY 1
     )
     SELECT hours.h AS hour,
            COALESCE(hits.total, 0)::int    AS total,
            COALESCE(hits.critical, 0)::int AS critical
       FROM hours
       LEFT JOIN hits ON hits.h = hours.h
      ORDER BY hours.h`,
    params
  );
  return rows;
}

/* Columns the table can be sorted on. Anything else falls back to newest
   first; the value never reaches the SQL, only its mapped column does. */
const SORT_COLUMNS = {
  machine_serial_no: dir => machineOrder('m.machine_serial_no', dir), shift_name: 'shift_name', alarm_code: 'a.alarm_code',
  message: 'a.message', severity: 'a.severity', status: 'is_open', duration_seconds: 'duration_seconds',
  started_at: 'a.started_at', ended_at: 'a.ended_at'
};
const sortSql = (sort, dir) => {
  if (!sort || !Object.prototype.hasOwnProperty.call(SORT_COLUMNS, sort)) return '';
  const c = SORT_COLUMNS[sort], d = dir === 'asc' ? 'ASC' : 'DESC';
  return typeof c === 'function' ? `${c(d)}, ` : `${c} ${d} NULLS LAST, `;
};

/* The table's header filters (lib/table-query.js, 29 Oct 2026): severity,
   open or closed, the shift; search the alarm, its code and the machine.
   The table only — the tiles and charts keep the page's own filters. */
const HEAD = {
  filter: {
    severity: `CASE WHEN UPPER(a.severity) = 'CRITICAL' THEN 'CRITICAL' ELSE 'NORMAL' END`,
    status: `CASE WHEN a.ended_at IS NULL THEN 'open' ELSE 'closed' END`,
    shift_name: `COALESCE(${shiftLabelSql('s')}, 'Unassigned')`
  },
  search: { message: `COALESCE(a.message, '') || ' ' || COALESCE(a.alarm_type, '')`, alarm_code: 'a.alarm_code', machine_serial_no: 'm.machine_serial_no' }
};
function withHead(filter, q = {}) {
  const params = [...filter.params];
  const t = tableQuery(q, HEAD, params);
  return t.where.length ? { ...filter, sql: `${filter.sql}${t.where.map(w => ` AND ${w}`).join('')}`, params } : filter;
}

async function list(filter, { page = 1, limit = 20, sort, dir }) {
  const pageNum  = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(200, Math.max(1, Number(limit) || 20));
  const offset   = (pageNum - 1) * limitNum;

  const limitIdx  = filter.params.length + 1;
  const offsetIdx = filter.params.length + 2;

  const [dataRes, countRes] = await Promise.all([
    pool.query(
      `SELECT a.id, a.alarm_code, a.alarm_type, a.severity, a.message,
              a.started_at, a.ended_at, a.resolved_at, a.is_resolved,
              COALESCE(m.machine_serial_no, 'Unknown') AS machine_serial_no,
              COALESCE(${shiftLabelSql('s')}, 'Unassigned') AS shift_name,
              (a.ended_at IS NULL)                     AS is_open,
              EXTRACT(EPOCH FROM (COALESCE(a.ended_at, NOW()) - a.started_at))::int
                                                       AS duration_seconds
         FROM machine_alarms a
         LEFT JOIN machines m ON m.id = a.machine_id
         LEFT JOIN shifts   s ON s.id = a.shift_id
         ${filter.sql}
        ORDER BY ${sortSql(sort, dir)}a.started_at DESC, a.id DESC
        LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      [...filter.params, limitNum, offset]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS total
         FROM machine_alarms a
         LEFT JOIN machines m ON m.id = a.machine_id
         LEFT JOIN shifts   s ON s.id = a.shift_id
         ${filter.sql}`,
      filter.params
    )
  ]);

  const total = countRes.rows[0].total;
  return {
    data: dataRes.rows,
    total,
    page: pageNum,
    limit: limitNum,
    totalPages: Math.max(1, Math.ceil(total / limitNum))
  };
}

/** The distinct codes and types present, for the filter dropdowns. */
async function facets(companyId, { start, end }) {
  const { rows } = await pool.query(
    `SELECT DISTINCT a.alarm_type, a.alarm_code
       FROM machine_alarms a
      WHERE a.company_id = $1${plantSql('a.machine_id')}
        AND ($2::timestamptz IS NULL OR a.started_at >= $2)
        AND ($3::timestamptz IS NULL OR a.started_at <= $3)
      ORDER BY a.alarm_type, a.alarm_code
      LIMIT 200`,
    [companyId, start, end]
  );
  return {
    types: [...new Set(rows.map(r => r.alarm_type).filter(Boolean))],
    codes: [...new Set(rows.map(r => r.alarm_code).filter(Boolean))]
  };
}

/**
 * Everything the screen needs, in one response — or the parts asked for
 * (`part`, see parts.js): kpis = the cards and the alarm types for the
 * filter bar; charts = the four charts; table = Alarms Details.
 */
exports.getAlarms = async (q = {}) => {
  const want = parsePart(q.part);
  const companyId = q.company_id;
  const { start, end } = resolveRange(q);
  const machineId = parseId(q.machine_id, 'machine_id');
  const shiftId   = parseId(q.shift_id, 'shift_id');

  const filter = buildFilter({
    companyId, machineId, shiftId,
    alarmType: q.alarm_type, alarmCode: q.alarm_code, severity: q.severity,
    search: (q.search || '').trim(), start, end
  });

  // checked before any query is sent: a bad value must cost nothing
  const tableFilter = withHead(narrow(filter, q.show), q);

  // one day selected: the trend goes hour by hour, as the design draws it
  const oneDay = q.from && q.to && q.from === q.to;

  const [k, machines, shifts, severity, tr, rows, f, top, alarmPareto] = await Promise.all([
    when(want.kpis, () => kpis(filter)),
    when(want.charts, () => byMachine(filter)),
    when(want.charts, () => byShift(filter)),
    when(want.charts, () => bySeverity(filter)),
    when(want.charts, () => (oneDay ? hourlyTrend(filter, q.from) : trend(filter, { start, end }))),
    when(want.table, () => list(tableFilter, q)),
    when(want.kpis, () => facets(companyId, { start, end })),
    when(want.kpis, () => longest(filter)),
    when(want.charts, () => pareto(filter))
  ]);

  return {
    filters: {
      from: q.from || null, to: q.to || null,
      machine_id: machineId, shift_id: shiftId,
      alarm_type: q.alarm_type || null, alarm_code: q.alarm_code || null,
      severity: q.severity || null, search: (q.search || '').trim() || null,
      show: q.show && q.show !== 'all' ? String(q.show).toLowerCase() : null
    },
    ...(want.kpis && { kpis: { ...k, longest: top }, facets: f }),
    ...(want.charts && {
      by_machine: machines,
      by_shift: shifts,
      by_severity: severity,
      pareto: alarmPareto,
      trend: tr,
      trend_by: oneDay ? 'hour' : 'day'
    }),
    ...(want.table && { alarms: rows }),
    updated_at: new Date().toISOString()
  };
};

/** Flat rows for Excel / CSV. */
exports.getExportRows = async (q = {}) => {
  const { start, end } = resolveRange(q);
  const filter = buildFilter({
    companyId: q.company_id,
    machineId: parseId(q.machine_id, 'machine_id'),
    shiftId:   parseId(q.shift_id, 'shift_id'),
    alarmType: q.alarm_type, alarmCode: q.alarm_code, severity: q.severity,
    search: (q.search || '').trim(), start, end
  });

  // Bounded: an unbounded export on a year of alarms is a request that
  // never returns and a spreadsheet nobody can open. Narrowed by the card
  // the user clicked, and sorted as the table is, so the file matches it.
  const rows = await list(withHead(narrow(filter, q.show), q), { page: 1, limit: 200, sort: q.sort, dir: q.dir });

  const hhmm = s => {
    const n = Number(s) || 0;
    const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60);
    return `${h}h ${String(m).padStart(2, '0')}m`;
  };

  return rows.data.map(r => ({
    'Machine':    r.machine_serial_no,
    'Shift':      r.shift_name,
    'Alarm code': r.alarm_code || '',
    'Alarm name': r.alarm_type,
    'Severity':   String(r.severity).toUpperCase() === CRITICAL ? 'Critical' : 'Normal',
    'Generated':  r.started_at ? new Date(r.started_at).toISOString().replace('T', ' ').slice(0, 19) : '',
    'Closed':     r.ended_at   ? new Date(r.ended_at).toISOString().replace('T', ' ').slice(0, 19) : '',
    'Duration':   hhmm(r.duration_seconds),
    'Status':     r.is_open ? 'Open' : 'Closed',
    'Message':    r.message || ''
  }));
};

exports.resolveRange = resolveRange;
exports.buildFilter = buildFilter;
exports.paretoRows = paretoRows;
