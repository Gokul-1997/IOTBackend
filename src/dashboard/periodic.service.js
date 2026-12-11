/**
 * Phase 2 · Screen 4 — Periodic Maintenance Dashboard (read side).
 *
 * Answers the questions the screen asks, each as its own bounded query
 * rather than one wide join: what is due, what has slipped, is the plan
 * being kept to, and who is carrying it.
 *
 * Compliance is the number the screen exists for, so it is worth being
 * precise about what it means here: of the occurrences whose deadline has
 * passed, the share that were completed by that deadline. Grace days are
 * part of the deadline, not an excuse applied afterwards. Occurrences that
 * are not yet due are excluded entirely — counting them as compliant would
 * make a plant that has done nothing this year look perfect every January.
 */

const pool = require('../db');
const { plantSql, sharedEntityPlantSql } = require('../lib/read-scope');
const { idOrNull } = require('../lib/plant-scope');
const { parsePart, when } = require('./parts');
const { tableQuery } = require('../lib/table-query');
const { machineOrder } = require('../lib/machine-order');
const { priorityFor } = require('../maintenance/periodic-engine.service');

/* The Tickets table's header (lib/table-query.js, 29 Oct 2026). */
const HEAD = {
  sort: {
    ticket: 't.id', assignee: 'u.username', machine: dir => machineOrder('m.machine_serial_no', dir), title: 't.title',
    priority: `CASE t.priority WHEN 'CRITICAL' THEN 4 WHEN 'HIGH' THEN 3 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 1 END`, frequency: 's.frequency', due: 't.due_date', status: `CASE t.status WHEN 'OPEN' THEN 1 WHEN 'ASSIGNED' THEN 2 WHEN 'IN_PROGRESS' THEN 3 WHEN 'RESOLVED' THEN 4 WHEN 'CLOSED' THEN 5 END`,
    completed: 'COALESCE(t.resolved_at, t.closed_at)'
  },
  filter: { assignee: 'u.username', machine: 'm.machine_serial_no', priority: 't.priority', frequency: 's.frequency', status: 't.status' },
  search: { title: 't.title' }
};

/* Statuses that mean the work has not been done yet. */
const LIVE_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS'];
/* Statuses that mean it has. */
const DONE_STATUSES = ['RESOLVED', 'CLOSED'];

function httpError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/** Reject a bad machine filter as a client error rather than a 500 from SQL. */
function parseMachineId(machineId) {
  if (machineId === undefined || machineId === null || machineId === '') return null;
  const n = Number(machineId);
  if (!Number.isInteger(n) || n <= 0) throw httpError('machine_id must be a positive integer', 400);
  return n;
}

/**
 * The headline counts.
 *
 * Every figure is scoped to schedule-generated tickets — a breakdown
 * ticket is not periodic maintenance and would inflate the plan's
 * compliance with work that was never planned.
 */
async function kpis(companyId, machineId) {
  const { rows: [row] } = await pool.query(
    `WITH occ AS (
       SELECT t.id, t.status, t.due_date, t.resolved_at, t.closed_at,
              COALESCE(s.grace_days, 0) AS grace_days
         FROM maintenance_tickets t
         JOIN maintenance_schedules s ON s.id = t.schedule_id
        WHERE t.company_id = $1${plantSql('t.machine_id')}
          AND t.schedule_id IS NOT NULL
          AND ($2::int IS NULL OR t.machine_id = $2)
     ),
     judged AS (
       SELECT *,
              due_date + make_interval(days => grace_days) AS deadline,
              COALESCE(resolved_at, closed_at)             AS finished_at
         FROM occ
     )
     SELECT
       COUNT(*)                                                             AS scheduled,
       COUNT(*) FILTER (WHERE status = ANY($3)
                          AND (due_date AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date)
                                                                            AS due_today,
       COUNT(*) FILTER (WHERE status = ANY($3)
                          AND due_date >= NOW()
                          AND due_date <  NOW() + INTERVAL '7 days')        AS due_this_week,
       COUNT(*) FILTER (WHERE status = ANY($3) AND deadline < NOW())        AS overdue,
       COUNT(*) FILTER (WHERE status = ANY($4))                             AS completed,
       -- the compliance denominator: occurrences whose deadline has passed
       COUNT(*) FILTER (WHERE deadline < NOW())                             AS judged_total,
       COUNT(*) FILTER (WHERE deadline < NOW()
                          AND status = ANY($4)
                          AND finished_at IS NOT NULL
                          AND finished_at <= deadline)                      AS on_time,
       -- the company's schedules, whichever machine is chosen: none at all is
       -- a setup gap the page says in words, without loading the plan to know
       (SELECT COUNT(*) FROM maintenance_schedules s
         WHERE s.company_id = $1${plantSql('s.machine_id')} AND s.frequency IS NOT NULL)               AS plans
     FROM judged`,
    [companyId, machineId, LIVE_STATUSES, DONE_STATUSES]
  );

  const judged = Number(row.judged_total);
  return {
    scheduled:     Number(row.scheduled),
    due_today:     Number(row.due_today),
    due_this_week: Number(row.due_this_week),
    overdue:       Number(row.overdue),
    completed:     Number(row.completed),
    // null, not 0, when nothing has come due yet — "0% compliance" on a
    // plant with no deadlines behind it is a lie the screen would repeat.
    compliance_pct: judged > 0 ? Number(((Number(row.on_time) / judged) * 100).toFixed(1)) : null,
    compliance_basis: { on_time: Number(row.on_time), judged },
    plans:         Number(row.plans)
  };
}

/**
 * Compliance over the last 12 weeks, so the trend line shows whether the
 * plan is being kept to better or worse than it was.
 *
 * generate_series supplies the weeks, so a week in which nothing was due
 * appears as a gap rather than being missing from the chart entirely.
 */
async function complianceTrend(companyId, machineId) {
  const { rows } = await pool.query(
    `WITH weeks AS (
       SELECT generate_series(
                date_trunc('week', NOW() - INTERVAL '11 weeks'),
                date_trunc('week', NOW()),
                INTERVAL '1 week') AS week_start
     ),
     occ AS (
       SELECT date_trunc('week', t.due_date) AS week_start,
              t.status,
              t.due_date + make_interval(days => COALESCE(s.grace_days, 0)) AS deadline,
              COALESCE(t.resolved_at, t.closed_at) AS finished_at
         FROM maintenance_tickets t
         JOIN maintenance_schedules s ON s.id = t.schedule_id
        WHERE t.company_id = $1${plantSql('t.machine_id')}
          AND t.schedule_id IS NOT NULL
          AND ($2::int IS NULL OR t.machine_id = $2)
          AND t.due_date >= date_trunc('week', NOW() - INTERVAL '11 weeks')
     )
     SELECT w.week_start,
            COUNT(o.*) FILTER (WHERE o.deadline < NOW())                     AS judged,
            COUNT(o.*) FILTER (WHERE o.deadline < NOW()
                                 AND o.status = ANY($3)
                                 AND o.finished_at <= o.deadline)            AS on_time
       FROM weeks w
       LEFT JOIN occ o ON o.week_start = w.week_start
      GROUP BY w.week_start
      ORDER BY w.week_start`,
    [companyId, machineId, DONE_STATUSES]
  );

  return rows.map(r => ({
    week_start: r.week_start,
    judged:  Number(r.judged),
    on_time: Number(r.on_time),
    compliance_pct: Number(r.judged) > 0
      ? Number(((Number(r.on_time) / Number(r.judged)) * 100).toFixed(1))
      : null
  }));
}

/**
 * The calendar: how much work each frequency band has outstanding, and how
 * much of it has already slipped. This is the "Daily / Weekly / Monthly /
 * Quarterly / Half-Yearly / Yearly" breakdown the screen shows.
 */
async function byFrequency(companyId, machineId) {
  const { rows } = await pool.query(
    `SELECT s.frequency,
            COUNT(*) FILTER (WHERE t.status = ANY($3))                        AS open_count,
            COUNT(*) FILTER (WHERE t.status = ANY($3)
                               AND t.due_date + make_interval(days => COALESCE(s.grace_days,0)) < NOW())
                                                                              AS overdue_count,
            COUNT(*) FILTER (WHERE t.status = ANY($4))                        AS completed_count,
            MIN(t.due_date) FILTER (WHERE t.status = ANY($3))                 AS next_due_at
       FROM maintenance_tickets t
       JOIN maintenance_schedules s ON s.id = t.schedule_id
      WHERE t.company_id = $1${plantSql('t.machine_id')}
        AND t.schedule_id IS NOT NULL
        AND ($2::int IS NULL OR t.machine_id = $2)
      GROUP BY s.frequency
      ORDER BY s.frequency`,
    [companyId, machineId, LIVE_STATUSES, DONE_STATUSES]
  );

  return rows.map(r => ({
    frequency:       r.frequency,
    open:            Number(r.open_count),
    overdue:         Number(r.overdue_count),
    completed:       Number(r.completed_count),
    next_due_at:     r.next_due_at
  }));
}

/**
 * Who is carrying the work, and how much of theirs has slipped.
 *
 * Joins on assigned_to rather than the schedule's assigned_user_id: a
 * ticket can be handed to someone else after it is raised, and the
 * question is who holds it now.
 */
async function technicianWorkload(companyId, machineId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(u.username, 'Unassigned') AS technician,
            t.assigned_to                      AS user_id,
            COUNT(*) FILTER (WHERE t.status = ANY($3))                        AS open_count,
            COUNT(*) FILTER (WHERE t.status = ANY($3)
                               AND t.due_date + make_interval(days => COALESCE(s.grace_days,0)) < NOW())
                                                                              AS overdue_count
       FROM maintenance_tickets t
       JOIN maintenance_schedules s ON s.id = t.schedule_id
       LEFT JOIN users u ON u.id = t.assigned_to
      WHERE t.company_id = $1${plantSql('t.machine_id')}
        AND t.schedule_id IS NOT NULL
        AND ($2::int IS NULL OR t.machine_id = $2)
        AND t.status = ANY($3)
      GROUP BY u.username, t.assigned_to
      ORDER BY open_count DESC, technician`,
    [companyId, machineId, LIVE_STATUSES]
  );

  return rows.map(r => ({
    technician: r.technician,
    user_id:    r.user_id,
    open:       Number(r.open_count),
    overdue:    Number(r.overdue_count)
  }));
}

/**
 * The next occurrences due, whether or not they have slipped yet: the tickets
 * raised and still open, and each active schedule's next occurrence that has
 * no ticket yet (ticket_id null) — within the page's This Month and This Week
 * views. Tickets are raised only when an occurrence comes due, so before
 * (27 Nov 2026) a schedule just saved, or due next week, was in no list.
 */
async function upcoming(companyId, machineId, limit = 50) {   // enough for the page's This Month view
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT t.id, t.id AS ticket_id, t.schedule_id, t.title, t.due_date, t.priority, t.status,
              s.frequency, m.machine_serial_no,
              COALESCE(u.username, NULL) AS assigned_to_name,
              (t.due_date + make_interval(days => COALESCE(s.grace_days,0)) < NOW()) AS is_overdue
         FROM maintenance_tickets t
         JOIN maintenance_schedules s ON s.id = t.schedule_id
         JOIN machines m ON m.id = t.machine_id
         LEFT JOIN users u ON u.id = t.assigned_to
        WHERE t.company_id = $1${plantSql('t.machine_id')}
          AND t.schedule_id IS NOT NULL
          AND ($2::int IS NULL OR t.machine_id = $2)
          AND t.status = ANY($3)
       UNION ALL
       SELECT NULL::int, NULL::int, s.id, s.title, s.next_due_at, NULL, NULL,
              s.frequency, m.machine_serial_no,
              COALESCE(u.username, NULL),
              (s.next_due_at + make_interval(days => COALESCE(s.grace_days,0)) < NOW())
         FROM maintenance_schedules s
         JOIN machines m ON m.id = s.machine_id
         LEFT JOIN users u ON u.id = s.assigned_user_id
        WHERE s.company_id = $1${plantSql('s.machine_id')}
          AND s.is_active = TRUE AND s.frequency IS NOT NULL
          AND s.next_due_at IS NOT NULL AND s.next_due_at < NOW() + INTERVAL '32 days'
          AND ($2::int IS NULL OR s.machine_id = $2)
          -- a schedule's next occurrence before its ticket is raised; one already done is not upcoming
          AND NOT EXISTS (SELECT 1 FROM maintenance_tickets mt
                           WHERE mt.schedule_id = s.id AND mt.due_date = s.next_due_at)
     ) next_up
      ORDER BY due_date, ticket_id NULLS LAST, schedule_id
      LIMIT $4`,
    [companyId, machineId, LIVE_STATUSES, limit]
  );
  return rows;
}

/**
 * The ticket table, paginated and searchable.
 *
 * Ordered by (due_date, id): due_date is not unique — a nightly batch
 * raises many occurrences at the same instant — and pagination without a
 * total order repeats rows across page boundaries.
 */
async function tickets(companyId, machineId, { search = '', status = '', due = '', page = 1, limit = 10, head: q = {} }) {
  const pageNum  = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
  const offset   = (pageNum - 1) * limitNum;

  /*
   * The two queries do not take the same parameters, so they cannot share
   * one array. `where` is common to both; the live-status list is only used
   * by the data query's is_overdue expression, and limit/offset only by its
   * paging. Passing the union to both is what makes the count query receive
   * more parameters than it references — which Postgres rejects outright,
   * rather than ignoring the extras.
   */
  const values = [companyId, machineId];
  let where = `WHERE t.company_id = $1${plantSql('t.machine_id')}
                 AND t.schedule_id IS NOT NULL
                 AND ($2::int IS NULL OR t.machine_id = $2)`;

  if (search) {
    values.push(`%${search}%`);
    where += ` AND (t.title ILIKE $${values.length} OR m.machine_serial_no ILIKE $${values.length})`;
  }
  if (status) {
    values.push(String(status).toUpperCase());
    where += ` AND t.status = $${values.length}`;
  }

  /*
   * "Overdue" and "due today" are properties of an open ticket's due date,
   * not statuses, so they need their own predicate. The live-status array
   * is pushed onto `values` rather than referenced through the data
   * query's own $liveIdx: `where` is shared with the count query, and a
   * placeholder the count query cannot supply is rejected outright by
   * Postgres ("bind message supplies N parameters"), not ignored.
   */
  const dueFilter = String(due || '').toLowerCase();
  if (dueFilter === 'completed') {
    // the Completed tile: done, by the tile's own definition
    values.push(DONE_STATUSES);
    where += ` AND t.status = ANY($${values.length})`;
  } else if (dueFilter === 'overdue' || dueFilter === 'today') {
    values.push(LIVE_STATUSES);
    const liveParam = values.length;
    where += ` AND t.status = ANY($${liveParam})`;
    where += dueFilter === 'overdue'
      ? ` AND t.due_date + make_interval(days => COALESCE(s.grace_days,0)) < NOW()`
      // "today" is the calendar day in the plant's timezone, not the next
      // 24 hours — a ticket due at 09:00 is still due today at 17:00.
      : ` AND (t.due_date AT TIME ZONE 'Asia/Kolkata')::date
              = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`;
  }

  const head = tableQuery(q, HEAD, values);
  for (const w of head.where) where += ` AND ${w}`;

  const liveIdx   = values.length + 1;
  const limitIdx  = values.length + 2;
  const offsetIdx = values.length + 3;

  const dataQuery = `
    SELECT t.id, t.title, t.status, t.priority, t.due_date,
           COALESCE(t.resolved_at, t.closed_at) AS completed_at,
           s.frequency, s.grace_days,
           m.machine_serial_no,
           COALESCE(u.username, NULL) AS assigned_to_name,
           (t.status = ANY($${liveIdx})
            AND t.due_date + make_interval(days => COALESCE(s.grace_days,0)) < NOW()) AS is_overdue
      FROM maintenance_tickets t
      JOIN maintenance_schedules s ON s.id = t.schedule_id
      JOIN machines m ON m.id = t.machine_id
      LEFT JOIN users u ON u.id = t.assigned_to
      ${where}
     ORDER BY ${head.orderBy ? `${head.orderBy}, ` : ''}t.due_date DESC, t.id DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

  const countQuery = `
    SELECT COUNT(*)::int AS total
      FROM maintenance_tickets t
      JOIN maintenance_schedules s ON s.id = t.schedule_id
      JOIN machines m ON m.id = t.machine_id
      LEFT JOIN users u ON u.id = t.assigned_to
      ${where}`;

  const [dataRes, countRes] = await Promise.all([
    pool.query(dataQuery, [...values, LIVE_STATUSES, limitNum, offset]),
    pool.query(countQuery, values)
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

/** Everything the screen needs, in one response. */
/*
 * The whole screen, or the parts asked for (`part`, see parts.js): kpis =
 * the tiles; charts = the compliance trend, technician workload and Attention
 * Required; table = Upcoming Maintenance, the type-wise summary and the
 * tickets. The workload also gives the Overdue tile its "across N
 * technicians", so it comes with kpis or charts.
 */
exports.getPeriodic = async ({ company_id, machine_id, search, status, due, page, limit, part, head }) => {
  const want = parsePart(part);
  const machineId = parseMachineId(machine_id);

  const [k, trend, freq, workload, next, list] = await Promise.all([
    when(want.kpis, () => kpis(company_id, machineId)),
    when(want.charts, () => complianceTrend(company_id, machineId)),
    when(want.table, () => byFrequency(company_id, machineId)),
    when(want.kpis || want.charts, () => technicianWorkload(company_id, machineId)),
    when(want.table, () => upcoming(company_id, machineId)),
    when(want.table, () => tickets(company_id, machineId, { search, status, due, page, limit, head }))
  ]);

  return {
    filters: { machine_id: machineId, search: search || null, status: status || null, due: due || null },
    ...(want.kpis && { kpis: k }),
    ...((want.kpis || want.charts) && { technician_workload: workload }),
    ...(want.charts && { compliance_trend: trend }),
    ...(want.table && {
      by_frequency: freq,
      upcoming: next,
      tickets: list
    }),
    updated_at: new Date().toISOString()
  };
};

/** Flat rows for Excel / CSV export. */
exports.getExportRows = async ({ company_id, machine_id, search, status, due, head }) => {
  const machineId = parseMachineId(machine_id);
  // Bounded: an unbounded export on a plant with years of history is a
  // request that never returns and a spreadsheet nobody can open.
  const list = await tickets(company_id, machineId, { search, status, due, page: 1, limit: 100, head });

  return list.data.map(r => ({
    'Ticket':       r.id,
    'Machine':      r.machine_serial_no,
    'Task':         r.title,
    'Frequency':    r.frequency,
    'Priority':     r.priority,
    'Status':       r.status,
    'Due date':     r.due_date ? new Date(r.due_date).toISOString().slice(0, 10) : '',
    'Completed':    r.completed_at ? new Date(r.completed_at).toISOString().slice(0, 10) : '',
    'Overdue':      r.is_overdue ? 'Yes' : 'No',
    'Technician':   r.assigned_to_name || 'Unassigned'
  }));
};

exports.LIVE_STATUSES = LIVE_STATUSES;
exports.DONE_STATUSES = DONE_STATUSES;

/* ─────────────────────────────────────────────────────────────
   Schedules — the plan itself

   Separate from the ticket read side above because these write. The
   dashboard shows what the plan produced; this is where the plan is set.
   ───────────────────────────────────────────────────────────── */

const FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY'];

exports.listSchedules = async ({ company_id, machine_id }) => {
  const machineId = parseMachineId(machine_id);
  const { rows } = await pool.query(
    `SELECT s.id, s.machine_id, s.title, s.description, s.frequency,
            s.next_due_at, s.last_generated_at, s.grace_days,
            s.assigned_user_id, s.is_active, s.checklist,
            m.machine_serial_no,
            COALESCE(u.username, NULL) AS assigned_to_name
       FROM maintenance_schedules s
       JOIN machines m ON m.id = s.machine_id
       LEFT JOIN users u ON u.id = s.assigned_user_id
      WHERE s.company_id = $1${plantSql('s.machine_id')}
        AND s.frequency IS NOT NULL
        AND ($2::int IS NULL OR s.machine_id = $2)
      ORDER BY s.is_active DESC, s.next_due_at NULLS LAST, s.id`,
    [company_id, machineId]
  );
  return rows;
};

/**
 * Create or update one schedule.
 *
 * next_due_at is required on create and is the first occurrence, not the
 * date the rule was written — a monthly schedule entered today for work
 * that starts next Monday should raise its first ticket next Monday.
 */
exports.upsertSchedule = async ({
  id, company_id, machine_id, machine_ids, title, description, frequency,
  next_due_at, grace_days, assigned_user_id, checklist, is_active, user_id
}) => {
  /* One schedule per machine (3 Dec 2026, the user: "in maintenance also I
     need to select multiple machines"): machine_ids on a new schedule makes
     the same plan for each, in one transaction, and the answer is the list.
     An edit is one schedule on one machine. */
  const many = !id && Array.isArray(machine_ids);
  const machineIds = many ? [...new Set(machine_ids.map(parseMachineId))] : [parseMachineId(machine_id)];
  if (!machineIds.length || machineIds.some(m => !m)) throw httpError(many ? 'Choose at least one machine' : 'machine_id is required', 400);
  if (machineIds.length > 100) throw httpError('Choose at most 100 machines at once', 400);
  const machineId = machineIds[0];
  if (!title?.trim())      throw httpError('title is required', 400);
  if (!FREQUENCIES.includes(String(frequency).toUpperCase())) {
    throw httpError(`frequency must be one of ${FREQUENCIES.join(', ')}`, 400);
  }
  if (!next_due_at || Number.isNaN(Date.parse(next_due_at))) {
    throw httpError('next_due_at must be a valid date', 400);
  }

  const grace = Number(grace_days);
  if (!Number.isInteger(grace) || grace < 0 || grace > 365) {
    throw httpError('grace_days must be a whole number of days between 0 and 365', 400);
  }

  // The machines have to belong to the caller's company; without this a
  // schedule could be hung off another tenant's machine.
  const { rowCount: ok } = await pool.query(
    `SELECT 1 FROM machines WHERE id = ANY($1::int[]) AND company_id = $2${plantSql('id')}`,
    [machineIds, company_id]
  );
  if (ok !== machineIds.length) throw httpError('Machine not found or access denied', 404);

  const assignee = idOrNull(assigned_user_id, 'Assignee');
  if (assignee) {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM users WHERE id = $1 AND company_id = $2 AND is_active = TRUE${sharedEntityPlantSql('users')}`,
      [assignee, company_id]
    );
    if (!rowCount) throw httpError('Assignee not found or access denied', 404);
  }

  if (id) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [before] } = await client.query(
        `SELECT next_due_at FROM maintenance_schedules
         WHERE id = $1 AND company_id = $2 AND frequency IS NOT NULL${plantSql('machine_id')} FOR UPDATE`,
        [id, company_id]);
      if (!before) throw httpError('Schedule not found or access denied', 404);
      const { rows } = await client.query(
        `UPDATE maintenance_schedules
            SET machine_id = $3, title = $4, description = $5, frequency = $6,
                next_due_at = $7, grace_days = $8, assigned_user_id = $9,
                checklist = $10, is_active = $11, updated_at = NOW()
          WHERE id = $1 AND company_id = $2
          RETURNING *`,
        [id, company_id, machineId, title.trim(), description || null,
         String(frequency).toUpperCase(), next_due_at, grace,
         assignee, checklist ? JSON.stringify(checklist) : null,
         is_active !== false]
      );
      // its next ticket, not started yet, follows the edit (or goes, when the schedule is stopped)
      if (is_active === false) await dropReadyTicket(client, id, company_id);
      else await moveReadyTicket(client, rows[0], before.next_due_at);
      await client.query('COMMIT');
      return rows[0];
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  const { rows } = await pool.query(
    `INSERT INTO maintenance_schedules
       (company_id, machine_id, title, description, maintenance_type, frequency,
        scheduled_at, next_due_at, grace_days, assigned_user_id, checklist,
        is_active, created_by)
     SELECT $1, m.id, $3, $4, 'PREVENTIVE', $5, $6, $6, $7, $8, $9, $10, $11
       FROM unnest($2::int[]) WITH ORDINALITY AS m(id, n)
      ORDER BY m.n
     RETURNING *`,
    [company_id, machineIds, title.trim(), description || null,
     String(frequency).toUpperCase(), next_due_at, grace,
     assignee, checklist ? JSON.stringify(checklist) : null,
     is_active !== false, user_id]
  );
  return many ? rows : rows[0];
};

/**
 * Deactivate a schedule rather than delete it.
 *
 * Tickets it already produced reference it, and the compliance history is
 * read through that join — a hard delete would blank the frequency on
 * every past occurrence and quietly rewrite last quarter's numbers.
 */
exports.deleteSchedule = async ({ id, company_id }) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE maintenance_schedules
          SET is_active = FALSE, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND frequency IS NOT NULL${plantSql('machine_id')}`,
      [id, company_id]
    );
    if (!rowCount) throw httpError('Schedule not found or access denied', 404);
    await dropReadyTicket(client, id, company_id);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
};

/*
 * A schedule's next ticket is raised ahead of its date (the periodic engine,
 * 3 Dec 2026). While nobody has started it, it is still part of the plan:
 * editing the schedule moves it (machine, title, date, technician), stopping
 * the schedule removes it. One being worked on, done, or already due is the
 * record of real work and is never touched.
 */
async function moveReadyTicket(client, schedule, previousDueAt) {
  // the new date already has its ticket: the one at the old date is no longer the next one
  await client.query(
    `DELETE FROM maintenance_tickets r
      WHERE r.schedule_id = $1 AND r.company_id = $2 AND r.due_date = $3 AND r.due_date > NOW()
        AND r.status IN ('OPEN', 'ASSIGNED')
        AND EXISTS (SELECT 1 FROM maintenance_tickets o WHERE o.schedule_id = $1 AND o.due_date = $4 AND o.id <> r.id)`,
    [schedule.id, schedule.company_id, previousDueAt, schedule.next_due_at]
  );
  await client.query(
    `UPDATE maintenance_tickets
        SET machine_id = $3, title = $4, description = $5, due_date = $6, assigned_to = $7,
            priority = $8, status = CASE WHEN $7::int IS NULL THEN 'OPEN' ELSE 'ASSIGNED' END::ticket_status, updated_at = NOW()
      WHERE schedule_id = $1 AND company_id = $2 AND due_date = $9 AND due_date > NOW()
        AND status IN ('OPEN', 'ASSIGNED')`,
    [schedule.id, schedule.company_id, schedule.machine_id, schedule.title, schedule.description,
     schedule.next_due_at, schedule.assigned_user_id, priorityFor(schedule.frequency), previousDueAt]
  );
}

async function dropReadyTicket(client, scheduleId, companyId) {
  await client.query(
    `DELETE FROM maintenance_tickets
      WHERE schedule_id = $1 AND company_id = $2 AND due_date > NOW() AND status IN ('OPEN', 'ASSIGNED')`,
    [scheduleId, companyId]
  );
}

exports.FREQUENCIES = FREQUENCIES;
