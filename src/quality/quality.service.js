const crypto = require("crypto");
const db = require("../db");
const { ownedOrThrow } = require("../lib/tenant");
const historical = require("../lib/historical-production");
const { plantSql } = require("../lib/read-scope");
const timeline = require("../dashboard/timeline.service");

function qualityDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw Object.assign(new Error('date must be a valid YYYY-MM-DD calendar date.'), { status: 400 });
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw Object.assign(new Error('date must be a valid YYYY-MM-DD calendar date.'), { status: 400 });
  }
  return value;
}

// ─────────────────────────────────────────────────────────────
// Helper: shift planned seconds (duration minus break)
// ─────────────────────────────────────────────────────────────
function shiftPlannedSeconds(shift) {
  const [sh, sm] = shift.start_time.split(":").map(Number);
  const [eh, em] = shift.end_time.split(":").map(Number);
  const startMin = sh * 60 + sm;
  const endMin   = eh * 60 + em;
  const durationMin = endMin > startMin
    ? endMin - startMin
    : 1440 - startMin + endMin;
  return Math.max(1, durationMin - Number(shift.break_minutes || 0)) * 60;
}

// ─────────────────────────────────────────────────────────────
// Reason lines (8 Dec 2026, the user: "2 rejected — hole was big, and 1 more
// rejected — not fit"). A shift's rejects and rework are recorded as lines,
// each a quantity with its own reason. Each line is a quality_entries row of
// its own (reject_qty or rework_qty), so every report and OEE rollup that
// sums the table counts them unchanged.
// ─────────────────────────────────────────────────────────────
const KINDS = { REJECT: { qty: 'reject_qty', reason: 'rejection_reason' }, REWORK: { qty: 'rework_qty', reason: 'rework_reason' } };
const MAX_LINES_PER_KIND = 30;
const MAX_LINE_QTY = 1000000;
const SUGGESTION_DAYS = 180;
const MAX_SUGGESTIONS = 25;

const badRequest = message => Object.assign(new Error(message), { status: 400 });
// control characters (a pasted tab or line feed) read as spaces
const cleanReason = value => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim() : '') || null;
const reasonKey = reason => (reason || '').toLocaleLowerCase('en-IN');
const text = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const idOf = value => (value === null || value === undefined ? null : Number(value));

/** The rows read back as lines: an older row holding both a reject and a
 *  rework quantity becomes two. A quantity of 0 is no line. Each line keeps
 *  the component it was saved for, and that component's name then. */
function linesOf(rows) {
  const out = [];
  for (const row of rows) {
    for (const [kind, col] of Object.entries(KINDS)) {
      const qty = Number(row[col.qty]);
      if (Number.isFinite(qty) && qty > 0) {
        out.push({ kind, qty: Math.round(qty), reason: cleanReason(row[col.reason]),
                   component_id: idOf(row.component_id), component_name: text(row.component_name) });
      }
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// Components (8 Dec 2026, the user: "in case 2 components run that time,
// select which component"). A line can be for a component that ran on the
// machine in the shift — its jobs, earliest first — or for any other of the
// machine's components, in case its job was not started in the app.
// ─────────────────────────────────────────────────────────────
const MAX_COMPONENT_CHOICES = 300;

/** $1 company, $2 machine, $3 shift, $4 date; with `ids`, $5 the ids to look up. */
const componentChoicesSql = ids => `
  WITH win AS (
    SELECT (($4::date + s.start_time) AT TIME ZONE 'Asia/Kolkata') AS w_from,
           ((CASE WHEN s.start_time >= s.end_time THEN $4::date + INTERVAL '1 day' + s.end_time
                  ELSE $4::date + s.end_time END) AT TIME ZONE 'Asia/Kolkata') AS w_to
      FROM shifts s WHERE s.id = $3 AND s.company_id = $1
  ), ran AS (
    SELECT j.component_id, MIN(GREATEST(j.started_at, w.w_from)) AS first_at
      FROM machine_current_job j CROSS JOIN win w
     WHERE j.company_id = $1 AND j.machine_id = $2 AND j.component_id IS NOT NULL
       AND j.started_at < w.w_to
       AND (j.ended_at > w.w_from OR (j.ended_at IS NULL AND j.is_active))
     GROUP BY j.component_id
  )
  SELECT c.id, c.part_name, c.part_number, c.operation_number, (r.component_id IS NOT NULL) AS ran
    FROM components c
    LEFT JOIN ran r ON r.component_id = c.id
   WHERE c.company_id = $1 AND (c.machine_id = $2 OR r.component_id IS NOT NULL)${ids ? ' AND c.id = ANY($5::int[])' : ''}
   ORDER BY r.first_at NULLS LAST, LOWER(COALESCE(NULLIF(BTRIM(c.part_name), ''), c.part_number)) NULLS LAST, c.id
   ${ids ? '' : `LIMIT ${MAX_COMPONENT_CHOICES}`}`;

/** "Gear housing" — or its part number, when it has no name. */
const componentName = row => text(row.part_name) || text(row.part_number) || 'Unnamed part';

/** The components a line may be for, those that ran in the shift first.
 *  With `ids`, only those (to check what a save names, without a limit). */
async function componentChoices(client, { company_id, machine_id, shift_id, date }, ids) {
  const params = [company_id, Number(machine_id), Number(shift_id), date];
  if (ids) params.push(ids);
  const { rows } = await client.query(componentChoicesSql(ids), params);
  return rows.map(row => ({
    id: Number(row.id),
    name: componentName(row),
    part_number: text(row.part_number),
    operation_number: text(row.operation_number),
    ran: row.ran === true
  }));
}

/** "Hole oversize; Not fit" — the distinct reasons of one kind. */
function joinReasons(lines, kind) {
  const seen = new Map();
  for (const l of lines) if (l.kind === kind && l.reason && !seen.has(reasonKey(l.reason))) seen.set(reasonKey(l.reason), l.reason);
  return seen.size ? [...seen.values()].join('; ') : null;
}

/** The same reason typed twice for the same component is one line with both quantities. */
function mergeLines(lines) {
  const out = [];
  for (const l of lines) {
    const same = out.find(o => o.kind === l.kind && (o.component_id ?? null) === (l.component_id ?? null)
                               && reasonKey(o.reason) === reasonKey(l.reason));
    if (same) same.qty += l.qty; else out.push({ ...l });
  }
  return out;
}

/** REJECT or REWORK, as sent in any case; null when not sent. */
function parseKind(value) {
  if (value === undefined || value === null || value === '') return null;
  const kind = typeof value === 'string' ? value.toUpperCase() : '';
  if (!KINDS[kind]) throw badRequest('The type must be REJECT or REWORK.');
  return kind;
}

/** The lines as sent: an array of { kind: 'REJECT' | 'REWORK', qty, reason, component_id? }.
 *  Each keeps `pos`, its place among the lines of its kind, for messages. */
function parseLines(value) {
  if (!Array.isArray(value)) throw badRequest('Reason lines must be a list.');
  const seen = { REJECT: 0, REWORK: 0 };
  const lines = value.map((line, k) => {
    const at = `Line ${k + 1}`;
    if (!line || typeof line !== 'object' || Array.isArray(line)) throw badRequest(`${at} must have a type, a quantity and a reason.`);
    const kind = typeof line.kind === 'string' ? line.kind.toUpperCase() : '';
    if (!KINDS[kind]) throw badRequest(`${at}: the type must be REJECT or REWORK.`);
    const qty = typeof line.qty === 'string' && line.qty.trim() ? Number(line.qty) : line.qty;
    if (!Number.isSafeInteger(qty) || qty < 1 || qty > MAX_LINE_QTY) throw badRequest(`${at}: the quantity must be a whole number of parts, 1 or more.`);
    if (line.reason !== undefined && line.reason !== null
        && (typeof line.reason !== 'string' || line.reason.length > 500 || line.reason.includes('\u0000'))) {
      throw badRequest(`${at}: the reason must be text of at most 500 characters.`);
    }
    let component_id = null;
    if (line.component_id !== undefined && line.component_id !== null && line.component_id !== '') {
      const id = typeof line.component_id === 'string' && line.component_id.trim() ? Number(line.component_id) : line.component_id;
      if (!Number.isSafeInteger(id) || id < 1) throw badRequest(`${at}: the component is not valid.`);
      component_id = id;
    }
    seen[kind] += 1;
    return { kind, qty, reason: cleanReason(line.reason), component_id, component_name: null, pos: seen[kind] };
  });
  for (const kind of Object.keys(KINDS)) {
    if (lines.filter(l => l.kind === kind).length > MAX_LINES_PER_KIND) {
      throw badRequest(`At most ${MAX_LINES_PER_KIND} ${kind === 'REJECT' ? 'reject' : 'rework'} reasons can be saved for one shift.`);
    }
  }
  return mergeLines(lines);
}

/** Reasons this company used in the last six months, most used first. */
async function reasonSuggestions(companyId) {
  const { rows } = await db.query(
    `SELECT kind, reason, SUM(n)::int AS n, MAX(latest) AS latest FROM (
       SELECT 'REJECT' AS kind, BTRIM(q.rejection_reason) AS reason, COUNT(*) AS n, MAX(q.id) AS latest
         FROM quality_entries q
         JOIN machines m ON m.id = q.machine_id AND m.company_id = $1
        WHERE q.reject_qty > 0 AND NULLIF(BTRIM(q.rejection_reason), '') IS NOT NULL
          AND q.shift_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${SUGGESTION_DAYS}${plantSql('q.machine_id')}
        GROUP BY BTRIM(q.rejection_reason)
       UNION ALL
       SELECT 'REWORK', BTRIM(q.rework_reason), COUNT(*), MAX(q.id)
         FROM quality_entries q
         JOIN machines m ON m.id = q.machine_id AND m.company_id = $1
        WHERE q.rework_qty > 0 AND NULLIF(BTRIM(q.rework_reason), '') IS NOT NULL
          AND q.shift_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${SUGGESTION_DAYS}${plantSql('q.machine_id')}
        GROUP BY BTRIM(q.rework_reason)
     ) used
     GROUP BY kind, reason
     ORDER BY n DESC, latest DESC
     LIMIT 200`,
    [companyId]
  );
  const out = { rejection: [], rework: [] };
  const seen = { rejection: new Set(), rework: new Set() };
  for (const row of rows) {
    const list = row.kind === 'REWORK' ? 'rework' : 'rejection';
    const reason = cleanReason(row.reason);
    if (!reason || seen[list].has(reasonKey(reason)) || out[list].length >= MAX_SUGGESTIONS) continue;
    seen[list].add(reasonKey(reason));
    out[list].push(reason);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// The checks a save is held to (10 Dec 2026, the user: "for one component,
// only as many rejected and rework parts as it made — equal or below — each
// with its reason; and any other strong validation that is missing").
// ─────────────────────────────────────────────────────────────
const KIND_WORDS = { REJECT: 'Rejected', REWORK: 'Rework' };

/** Why a line's reason cannot be saved, or null: every line says what was
 *  wrong with its parts, in words — not a dash or a number. */
function reasonProblem(reason) {
  if (!reason) return 'enter the reason for these parts.';
  if (reason.length < 2 || !/\p{L}/u.test(reason)) return 'write the reason in words, e.g. "Hole oversize".';
  return null;
}

/** Every line being saved has a reason worth keeping. */
function requireReasons(lines) {
  for (const line of lines) {
    const problem = reasonProblem(line.reason);
    if (problem) throw badRequest(`${KIND_WORDS[line.kind]} line ${line.pos || 1}: ${problem}`);
  }
}

/**
 * A fingerprint of the saved lines of one kind. A dialog sends back the one
 * it opened on; a save over lines someone changed since then is refused
 * rather than quietly undoing that person's work.
 */
function kindVersion(rows, kind) {
  const col = KINDS[kind];
  const mine = rows.filter(row => Number(row[col.qty]) > 0)
    .map(row => [Number(row.id), Math.round(Number(row[col.qty])), cleanReason(row[col.reason]), idOf(row.component_id)])
    .sort((a, b) => a[0] - b[0]);
  return crypto.createHash('sha256').update(JSON.stringify(mine)).digest('hex').slice(0, 16);
}

function parseVersion(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9a-f]{16}$/.test(value)) {
    throw badRequest('These lines came from a page that is out of date. Reload the page and try again.');
  }
  return value;
}

/**
 * What the machine made in the shift: in all, by the component of each job
 * that ran, and with no job on record — the Shift Timeline's own split. A
 * job whose component has since been deleted counts with no job: its parts
 * are no longer any component's.
 */
async function madeInShift({ company_id, machine_id, shift_id, date }) {
  const made = await timeline.shiftParts({ machineId: Number(machine_id), companyId: company_id, shiftId: Number(shift_id), date });
  const byComponent = new Map();
  let withoutJob = made.without_job;
  for (const job of made.jobs) {
    if (job.component_id === null || job.component_id === undefined) withoutJob += job.parts;
    else byComponent.set(job.component_id, (byComponent.get(job.component_id) || 0) + job.parts);
  }
  return { started: made.started, live: made.live, total: made.total, without_job: withoutJob, byComponent };
}

/**
 * The first limit the lines break, or null. Rejected and rework parts are
 * parts that were made: in all, no more than the shift made; for one
 * component, no more than its jobs made; for components with no job in the
 * shift, together no more than what was made with no job on record. A line
 * whose component is not specified counts toward the shift's limit alone.
 *
 * A limit already broken before this save (the output corrected since, or
 * lines saved before these checks) stops only a save that makes it worse:
 * the save that mends it must always go through.
 */
function overLimit(all, before, made) {
  const count = (lines, test) => lines.reduce((n, l) => n + (test(l) ? l.qty : 0), 0);
  const broken = (test, limit) => {
    const entered = count(all, test);
    return entered > limit && entered > count(before, test) ? entered : null;
  };
  const any = () => true;
  if (!made.started || made.total <= 0) {
    const entered = broken(any, 0);
    return entered === null ? null : { scope: made.started ? 'nothing_made' : 'not_started', limit: 0, entered };
  }
  for (const [id, limit] of made.byComponent) {
    const entered = broken(l => l.component_id === id, limit);
    if (entered !== null) return { scope: 'component', component_id: id, limit, entered };
  }
  const offJob = l => l.component_id !== null && l.component_id !== undefined && !made.byComponent.has(l.component_id);
  const offJobEntered = broken(offJob, made.without_job);
  if (offJobEntered !== null) {
    return { scope: 'no_job', component_ids: [...new Set(all.filter(offJob).map(l => l.component_id))],
             limit: made.without_job, entered: offJobEntered };
  }
  const total = broken(any, made.total);
  return total === null ? null : { scope: 'shift', limit: made.total, entered: total };
}

const partsWord = n => `${n} ${n === 1 ? 'part' : 'parts'}`;

/** The limit broken, in words, with its figures. */
function limitMessage(problem, { nameOf, live, reject, rework }) {
  const made = live ? 'made so far in this shift' : 'made in this shift';
  switch (problem.scope) {
    case 'not_started':
      return 'This shift has not started yet: rejected and rework parts can be recorded once it has made parts.';
    case 'nothing_made':
      return 'No parts are recorded as made on this machine in this shift, so none can be rejected or reworked. '
        + 'If parts were made, check that the machine is connected and counting its parts.';
    case 'component':
      return `${nameOf(problem.component_id)}: ${problem.entered} rejected and rework parts, but only ${problem.limit} ${problem.limit === 1 ? 'was' : 'were'} ${made}.`;
    case 'no_job': {
      const who = problem.component_ids.map(nameOf).join(', ');
      const it = problem.component_ids.length === 1 ? 'it' : 'them';
      return problem.limit > 0
        ? `${who}: no job was started for ${it} in this shift. Only the ${partsWord(problem.limit)} made with no job on record can be rejected or reworked for ${it} — ${problem.entered} entered.`
        : `${who}: no job was started for ${it} in this shift, so no parts of ${it} are on record. Choose the component that ran.`;
    }
    default:
      return `Rejected (${reject}) and rework (${rework}) parts together are ${reject + rework}, but only ${partsWord(problem.limit)} ${problem.limit === 1 ? 'was' : 'were'} ${made}.`;
  }
}

// ─────────────────────────────────────────────────────────────
// GET QUALITY DASHBOARD
// ─────────────────────────────────────────────────────────────
exports.getQualityDashboardService = async ({ company_id, machine_id, shift_id, date }) => {
  date = qualityDate(date);
  // Validate the referenced machine and shared/owned shift before reading totals.
  await ownedOrThrow(company_id, { machine_id, shift_id });

  // 1. Machine info + target
  const { rows: machineRows } = await db.query(
    `SELECT
       m.id,
       m.machine_serial_no,
       m.image_url,
       COALESCE(o.operator_name, '-')    AS operator_name,
       COALESCE(c.part_number, '')       AS component_id,
       COALESCE(mcj.part_name, '-')      AS part_name,
       COALESCE(c.operation_number, '')  AS operation_number,
       COALESCE(mcj.target_qty, 0)       AS target_qty,
       EXTRACT(EPOCH FROM COALESCE(c.cycle_time, '0'))::int AS cycle_time_seconds,
       COALESCE(c.multiplication_factor, 1)               AS multiplication_factor
     FROM machines m
     LEFT JOIN machine_current_job mcj
       ON mcj.machine_id = m.id AND mcj.is_active = TRUE
     LEFT JOIN components c ON c.id = mcj.component_id
     LEFT JOIN operators o ON o.id = (
       SELECT oma.operator_id
       FROM operator_machine_assignments oma
       INNER JOIN operator_shift_assignments osa
         ON osa.operator_id = oma.operator_id
        AND osa.shift_id = $2
        AND osa.is_active = TRUE
        AND (osa.effective_to IS NULL OR osa.effective_to >= $3::date)
       WHERE oma.machine_id = m.id
         AND oma.is_active = TRUE
         AND (oma.assigned_to IS NULL OR oma.assigned_to >= $3::date)
       LIMIT 1
     )
     WHERE m.id = $1 AND m.company_id = $4`,
    [machine_id, shift_id, date, company_id]
  );

  const machine = machineRows[0] || {};

  // 2. Shift info (for planned seconds)
  const { rows: shiftRows } = await db.query(
    `SELECT start_time, end_time, break_minutes FROM shifts WHERE id = $1 AND company_id = $2`,
    [shift_id, company_id]
  );
  const shift = shiftRows[0];
  const plannedSeconds = shift ? shiftPlannedSeconds(shift) : 0;

  // Read the bounded shift once; reuse its rows for totals and the chart.
  const { rows: hourlyRows } = await db.query(historical.rowsSQL, [company_id, [Number(machine_id)], shift_id, date]);
  const produced = hourlyRows.reduce((sum, row) => sum + Number(row.produced_qty || 0), 0);

  // 4. Quality entries: one row per reason line (8 Dec 2026), or a single
  //    older row carrying both quantities — every reader sums them.
  const { rows: qRows } = await db.query(
    `SELECT id, reject_qty, rework_qty, rejection_reason, rework_reason, component_id, component_name
     FROM quality_entries
     WHERE machine_id = $1
       AND shift_id   = $2
       AND COALESCE(shift_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date) = $3::date
     ORDER BY id`,
    [machine_id, shift_id, date]
  );

  // 5. The reasons this company has used lately, to pick from when typing one
  const suggestions = await reasonSuggestions(company_id);

  // 6. The components a line can be for: those that ran in the shift first.
  //    A line names its component as it is called now, or as it was called
  //    when saved if it has since been deleted or moved.
  const components = await componentChoices(db, { company_id, machine_id, shift_id, date });
  const named = new Map(components.map(c => [c.id, c.name]));
  const lines = linesOf(qRows).map(l => ({ ...l, component_name: named.get(l.component_id) ?? l.component_name }));

  // 7. What the machine made in the shift, and each component of it: the
  //    limits a save is held to (10 Dec 2026). If it cannot be read the page
  //    still opens; a save then reads it again, and says so if it cannot.
  let made = null;
  try {
    made = await madeInShift({ company_id, machine_id, shift_id, date });
  } catch (error) {
    console.error('Quality: the parts made in the shift could not be read', error);
  }

  const reject   = qRows.reduce((sum, row) => sum + Math.max(0, Number(row.reject_qty) || 0), 0);
  const rework   = qRows.reduce((sum, row) => sum + Math.max(0, Number(row.rework_qty) || 0), 0);
  const accepted = Math.max(0, produced - reject - rework);
  const quality_percent = produced > 0
    ? +((accepted / produced) * 100).toFixed(2)
    : null;

  // GET is read-only. Scheduled rollups persist summaries; opening a dashboard
  // must never change historical results using the currently active component.
  const oee = historical.metrics(hourlyRows, plannedSeconds, accepted);
  const hourlyQualityKnown = reject === 0 && rework === 0;
  const hourly = hourlyRows.map(h => {
    const hProduced = Number(h.produced_qty || 0);
    return {
      hour: h.hour_start, run_seconds: Number(h.run_seconds || 0), idle_seconds: Number(h.idle_seconds || 0), produced_qty: hProduced,
      accepted: hourlyQualityKnown ? hProduced : null,
      reject: hourlyQualityKnown ? 0 : null, rework: hourlyQualityKnown ? 0 : null,
      measurement_basis: hourlyQualityKnown ? 'SHIFT_HAS_NO_REJECTS' : 'HOURLY_QUALITY_NOT_MEASURED',
      ...historical.metrics([h], Number(h.planned_seconds || 3600), hourlyQualityKnown ? hProduced : null)
    };
  });

  return {
    machine: {
      id:               machine.id,
      machine_serial_no: machine.machine_serial_no,
      image_url:         machine.image_url,
      operator_name:     machine.operator_name,
      component_id:      machine.component_id,
      part_name:         machine.part_name,
      operation_number:  machine.operation_number,
      target_qty:        Number(machine.target_qty || 0)
    },
    production: {
      target_qty: Number(machine.target_qty || 0),
      produced,
      accepted,
      reject,
      rework,
      quality_percent
    },
    // every reason with its own quantity and component, in the order entered
    quality_lines: lines,
    // the same reasons as one line each, for screens that show a summary
    quality_reasons: {
      rejection: joinReasons(lines, 'REJECT'),
      rework: joinReasons(lines, 'REWORK')
    },
    reason_suggestions: suggestions,
    // what a line can be for; `ran`: the machine ran it in this shift, and
    // `made` the parts its jobs made in it (null: no job for it in the shift)
    components: components.map(c => ({ ...c, made: made ? (made.byComponent.get(c.id) ?? (c.ran ? 0 : null)) : null })),
    // the shift's parts: in all (the same as production.produced), and made
    // with no job on record; null when they could not be read
    made: made && { started: made.started, live: made.live, total: made.total, without_job: made.without_job },
    // sent back with a save, so lines changed by someone else meanwhile are not overwritten
    versions: { REJECT: kindVersion(qRows, 'REJECT'), REWORK: kindVersion(qRows, 'REWORK') },
    oee,
    hourly
  };
};

// ─────────────────────────────────────────────────────────────
// SAVE the rejects and rework of a machine + shift + date
//
// The lines sent replace the ones saved: what the dialog shows is what is
// kept. With `kind` (8 Dec 2026: Rejected and Rework are separate dialogs)
// only that kind's lines are replaced — the other kind's stay as saved. With
// `version` too (10 Dec 2026), the lines of that kind must still be the ones
// the dialog opened on: someone else's save in between is not overwritten.
// Without a kind every line is replaced, as before. An older client still
// sends one total of each with one reason; that is read as up to two lines,
// and a reason it leaves out keeps the reasons already saved for those parts.
//
// Every save is held to the parts made (10 Dec 2026): see overLimit. Every
// line sent has its reason.
// ─────────────────────────────────────────────────────────────
exports.upsertQualityEntryService = async ({
  company_id,
  machine_id,
  shift_id,
  date,
  kind,
  lines,
  version,
  reject_qty,
  rework_qty,
  rejection_reason,
  rework_reason,
  user_id
}) => {
  date = qualityDate(date);
  const reason = (value, label) => {
    if (value === undefined || value === null) return value;
    if (typeof value !== 'string' || value.length > 500 || value.includes('\u0000')) {
      throw badRequest(`${label} must be text of at most 500 characters.`);
    }
    return cleanReason(value);
  };
  const scope = parseKind(kind);
  if (scope && lines === undefined) throw badRequest('Send the reason lines to save rejected or rework parts on their own.');
  const expected = parseVersion(version);
  let sent = null;
  let totals = null;
  if (lines !== undefined) {
    sent = parseLines(lines);
    // the other kind's lines may come along (for an API that replaces both): they are not changed here
    if (scope) sent = sent.filter(l => l.kind === scope);
    requireReasons(sent);
  } else {
    reject_qty = Number(reject_qty);
    rework_qty = Number(rework_qty);
    if (![reject_qty, rework_qty].every(value => Number.isSafeInteger(value) && value >= 0)) {
      throw badRequest('Reject and rework quantities must be non-negative whole numbers.');
    }
    totals = {
      REJECT: { qty: reject_qty, reason: reason(rejection_reason, 'Rejection reason') },
      REWORK: { qty: rework_qty, reason: reason(rework_reason, 'Rework reason') }
    };
  }

  // What the shift made, read before the lock is taken: output only grows,
  // so a part made meanwhile can only make room. The ids are checked first.
  await ownedOrThrow(company_id, { machine_id, shift_id });
  let made;
  try {
    made = await madeInShift({ company_id, machine_id, shift_id, date });
  } catch (error) {
    if (error.status) throw error;
    console.error('Quality save: the parts made in the shift could not be read', error);
    throw Object.assign(new Error('The parts made in this shift could not be checked just now. Try again in a minute.'), { status: 503 });
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await ownedOrThrow(company_id, { machine_id, shift_id }, client);
    // This parent row exists even before the first quality entry. Locking it
    // serializes two first saves as well as later edits, on every API server.
    const { rows: machines } = await client.query(
      `SELECT id FROM machines WHERE id=$1 AND company_id=$2${plantSql('id')} FOR UPDATE`,
      [machine_id, company_id]
    );
    if (!machines.length) throw Object.assign(new Error('Machine not found'), { status: 404 });

    const { rows: existing } = await client.query(
      `SELECT id, reject_qty, rework_qty, rejection_reason, rework_reason, component_id, component_name FROM quality_entries
       WHERE machine_id = $1
         AND shift_id   = $2
         AND COALESCE(shift_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date) = $3::date
       ORDER BY id
       FOR UPDATE`,
      [machine_id, shift_id, date]
    );
    if (scope && expected && kindVersion(existing, scope) !== expected) {
      throw Object.assign(new Error(`Someone else changed the ${scope === 'REJECT' ? 'rejected' : 'rework'} parts of this shift after you opened them. `
        + 'Load the latest, then make your change again.'), { status: 409, code: 'QUALITY_CHANGED' });
    }
    const before = linesOf(existing);

    // A component named on a line must be one of the machine's, or one it ran
    // in the shift, or the one the line was already saved for (it may since
    // have moved): never another machine's or company's. Its name is kept.
    const names = new Map(before.filter(l => l.component_id !== null).map(l => [l.component_id, l.component_name]));
    const wanted = [...new Set((sent || []).map(l => l.component_id).filter(id => id !== null))];
    if (wanted.length) {
      const known = new Set(names.keys());
      for (const c of await componentChoices(client, { company_id, machine_id, shift_id, date }, wanted)) { names.set(c.id, c.name); known.add(c.id); }
      if (wanted.some(id => !known.has(id))) {
        throw badRequest('A component chosen is not one of this machine\'s components. Reload the page and choose again.');
      }
      for (const l of sent) if (l.component_id !== null) l.component_name = (names.get(l.component_id) || '').slice(0, 255) || null;
    }

    const keep = sent || fromTotals(totals, before);
    // with a kind, the other kind's saved lines stay as they are
    const all = scope ? [...before.filter(l => l.kind !== scope), ...keep] : keep;
    const reject = all.filter(l => l.kind === 'REJECT').reduce((n, l) => n + l.qty, 0);
    const rework = all.filter(l => l.kind === 'REWORK').reduce((n, l) => n + l.qty, 0);
    const problem = overLimit(all, before, made);
    if (problem) {
      // a component known only by a line saved without its name is looked up
      const unnamed = (problem.component_ids || [problem.component_id]).filter(id => id && !names.get(id));
      if (unnamed.length) {
        for (const c of await componentChoices(client, { company_id, machine_id, shift_id, date }, unnamed)) names.set(c.id, c.name);
      }
      const nameOf = id => names.get(id) || 'A component';
      throw Object.assign(new Error(limitMessage(problem, { nameOf, live: made.live, reject, rework })),
        { status: 422, code: 'QUALITY_OVER_MADE', limit: problem });
    }

    // What goes: every saved row, or with a kind the rows of that kind. An
    // older row holding both kinds loses only this kind's quantity and reason.
    const has = (row, k) => Number(row[KINDS[k].qty]) > 0;
    const other = scope === 'REJECT' ? 'REWORK' : 'REJECT';
    const touched = scope ? existing.filter(row => has(row, scope)) : existing;
    const remove = scope ? touched.filter(row => !has(row, other)) : existing;
    const clear = scope ? touched.filter(row => has(row, other)) : [];
    if (remove.length) {
      await client.query('DELETE FROM quality_entries WHERE id = ANY($1::bigint[])', [remove.map(row => Number(row.id))]);
    }
    if (clear.length) {
      await client.query(
        `UPDATE quality_entries SET ${KINDS[scope].qty} = 0, ${KINDS[scope].reason} = NULL WHERE id = ANY($1::bigint[])`,
        [clear.map(row => Number(row.id))]
      );
    }
    if (keep.length) {
      await client.query(
        `INSERT INTO quality_entries (machine_id, shift_id, shift_date, reject_qty, rework_qty, entered_by, rejection_reason, rework_reason,
                                      component_id, component_name)
         SELECT $1, $2, $3::date, line.reject_qty, line.rework_qty, $4, line.rejection_reason, line.rework_reason,
                line.component_id, line.component_name
           FROM unnest($5::int[], $6::int[], $7::text[], $8::text[], $9::int[], $10::text[])
                AS line(reject_qty, rework_qty, rejection_reason, rework_reason, component_id, component_name)`,
        [machine_id, shift_id, date, user_id,
          keep.map(l => (l.kind === 'REJECT' ? l.qty : 0)),
          keep.map(l => (l.kind === 'REWORK' ? l.qty : 0)),
          keep.map(l => (l.kind === 'REJECT' ? l.reason : null)),
          keep.map(l => (l.kind === 'REWORK' ? l.reason : null)),
          keep.map(l => l.component_id ?? null),
          keep.map(l => l.component_name ?? null)]
      );
    }
    await client.query('COMMIT');
    return { action: touched.length ? 'updated' : 'created', reject, rework, lines: keep.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

/**
 * An older client's totals as lines. A reason it sent goes with its total;
 * a reason it left out keeps the saved lines when the total is unchanged,
 * or else the saved reasons together.
 */
function fromTotals(totals, saved) {
  const out = [];
  for (const kind of Object.keys(KINDS)) {
    const { qty, reason } = totals[kind];
    if (!(qty > 0)) continue;
    if (reason !== undefined) { out.push({ kind, qty, reason, component_id: null, component_name: null }); continue; }
    const before = saved.filter(l => l.kind === kind);
    if (before.reduce((n, l) => n + l.qty, 0) === qty) out.push(...before);
    else out.push({ kind, qty, reason: joinReasons(before, kind)?.slice(0, 500) || null, component_id: null, component_name: null });
  }
  return mergeLines(out);
}

exports._internal = { linesOf, parseLines, parseKind, mergeLines, fromTotals, joinReasons, componentChoices,
  reasonProblem, kindVersion, overLimit, limitMessage, madeInShift };
