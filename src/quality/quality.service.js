const db = require("../db");
const { ownedOrThrow } = require("../lib/tenant");
const historical = require("../lib/historical-production");
const { plantSql } = require("../lib/read-scope");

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
const cleanReason = value => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '') || null;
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

/** The lines as sent: an array of { kind: 'REJECT' | 'REWORK', qty, reason, component_id? }. */
function parseLines(value) {
  if (!Array.isArray(value)) throw badRequest('Reason lines must be a list.');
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
    return { kind, qty, reason: cleanReason(line.reason), component_id, component_name: null };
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
    // what a line can be for; `ran`: the machine ran it in this shift
    components,
    oee,
    hourly
  };
};

// ─────────────────────────────────────────────────────────────
// SAVE the rejects and rework of a machine + shift + date
//
// The lines sent replace the ones saved: what the dialog shows is what is
// kept. With `kind` (8 Dec 2026: Rejected and Rework are separate dialogs)
// only that kind's lines are replaced — the other kind's stay as saved, even
// if someone changed them since this dialog opened. Without it every line is
// replaced, as before. An older client still sends one total of each with one
// reason; that is read as up to two lines, and a reason it leaves out keeps
// the reasons already saved for those parts.
// ─────────────────────────────────────────────────────────────
exports.upsertQualityEntryService = async ({
  company_id,
  machine_id,
  shift_id,
  date,
  kind,
  lines,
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
  let sent = null;
  let totals = null;
  if (lines !== undefined) {
    sent = parseLines(lines);
    // the other kind's lines may come along (for an API that replaces both): they are not changed here
    if (scope) sent = sent.filter(l => l.kind === scope);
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
    // Include the first partial hour of a shift, with the same overlap rule as
    // the historical dashboard. Never count another company's rollup rows.
    const { rows: prodRows } = await client.query(
      `SELECT COALESCE(SUM(produced_qty), 0) AS produced
       FROM production_hourly ph
       JOIN shifts s ON s.id = ph.shift_id AND s.company_id=$4
       WHERE ph.company_id=$4 AND ph.machine_id = $1
         AND ph.shift_id   = $2
         AND ph.hour_start + INTERVAL '1 hour' > ($3::date + s.start_time) AT TIME ZONE 'Asia/Kolkata'
         AND ph.hour_start <  (
               CASE WHEN s.start_time >= s.end_time
                    THEN ($3::date + INTERVAL '1 day' + s.end_time)
                    ELSE ($3::date + s.end_time)
               END
             ) AT TIME ZONE 'Asia/Kolkata'`,
      [machine_id, shift_id, date, company_id]
    );
    const produced = Number(prodRows[0]?.produced || 0);

    const { rows: existing } = await client.query(
      `SELECT id, reject_qty, rework_qty, rejection_reason, rework_reason, component_id, component_name FROM quality_entries
       WHERE machine_id = $1
         AND shift_id   = $2
         AND COALESCE(shift_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date) = $3::date
       ORDER BY id
       FOR UPDATE`,
      [machine_id, shift_id, date]
    );
    const before = linesOf(existing);

    // A component named on a line must be one of the machine's, or one it ran
    // in the shift, or the one the line was already saved for (it may since
    // have moved): never another machine's or company's. Its name is kept.
    const wanted = [...new Set((sent || []).map(l => l.component_id).filter(id => id !== null))];
    if (wanted.length) {
      const names = new Map(before.filter(l => l.component_id !== null).map(l => [l.component_id, l.component_name]));
      for (const c of await componentChoices(client, { company_id, machine_id, shift_id, date }, wanted)) names.set(c.id, c.name);
      if (wanted.some(id => !names.has(id))) {
        throw badRequest('A component chosen is not one of this machine\'s components. Reload the page and choose again.');
      }
      for (const l of sent) if (l.component_id !== null) l.component_name = (names.get(l.component_id) || '').slice(0, 255) || null;
    }

    const keep = sent || fromTotals(totals, before);
    // with a kind, the other kind's saved lines stay as they are
    const all = scope ? [...before.filter(l => l.kind !== scope), ...keep] : keep;
    const reject = all.filter(l => l.kind === 'REJECT').reduce((n, l) => n + l.qty, 0);
    const rework = all.filter(l => l.kind === 'REWORK').reduce((n, l) => n + l.qty, 0);
    if (produced > 0 && (reject + rework) > produced) {
      const err = new Error(`Reject (${reject}) + Rework (${rework}) cannot exceed produced quantity (${produced})`);
      err.status = 422;
      throw err;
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

exports._internal = { linesOf, parseLines, parseKind, mergeLines, fromTotals, joinReasons, componentChoices };
