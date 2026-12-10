/*
 * The machine page's shift timeline: the current shift as one bar of
 * Running / Idle / Alarm / Off periods, with the shift's breaks marked on it.
 *
 * Built from telemetry_raw, which carries a sample every few seconds. Only
 * the points where the state changes, or where the samples stop, are read
 * back (a window function over the shift) — about 10,000 samples a shift
 * come back as a few hundred rows at most, in ~50 ms on the machine index.
 *
 * The state of a sample is the one the machine list shows:
 *   - ALARM    the alarm flag is on (a machine in alarm has stopped),
 *   - RUNNING  RUN / RUNNING / CUTTING,
 *   - IDLE     anything else the machine reports,
 *   - OFF      no sample for longer than a minute — the list's own offline
 *              threshold — or nothing yet this shift.
 *
 * The downtime reasons booked on the machine this shift come with it (7 Dec
 * 2026): a reason the operator entered on the controller (migration 068
 * records it as a downtime event) used to appear on the page's banner and
 * the Downtime page, but never on this bar.
 *
 * So do the jobs that ran, with the parts each made (8 Dec 2026): a machine
 * can run two or three components in a day, one after another. And the same
 * bar is drawn for any past shift, or a whole day, on the Charts page.
 *
 * And the alarms the machine named (10 Dec 2026, the user: "Shift Timeline:
 * the downtime reason shows, but the alarm's name does not"): each Alarm
 * period of the bar with the alarms the controller reported in it.
 */
const db = require('../db');
const { plantSql, sharedEntityPlantSql } = require('../lib/read-scope');
const { shiftLabel } = require('../lib/shift-label');
const { parseDate } = require('./window');
const { jobRuns, jobParts } = require('./job-runs');

const GAP_MS   = 60 * 1000;
const IST_MS   = 330 * 60 * 1000;
const DAY_MIN  = 1440;

const httpError = (message, status) => Object.assign(new Error(message), { status });
const hm = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
const istDate = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istTime = ms => new Date(ms + IST_MS).toISOString().slice(11, 19);
const atIST = (date, time) => Date.parse(`${date}T${String(time).slice(0, 8)}+05:30`);

/** The shift running now — the same test the machine page's detail uses. */
async function currentShift(companyId) {
  const { rows } = await db.query(`
    SELECT id, shift_code, shift_name, start_time, end_time, break_minutes
      FROM shifts
     WHERE company_id = $1 AND is_active = true${sharedEntityPlantSql('shifts')}
       AND ((start_time <= end_time
             AND (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time BETWEEN start_time AND end_time)
         OR (start_time > end_time
             AND ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time >= start_time
               OR (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time <= end_time)))
     LIMIT 1`, [companyId]);
  return rows[0] || null;
}

/** Minutes from the shift's start to its end; a shift that ends at the time
 *  it starts runs a whole day. */
const shiftMinutes = shift => ((hm(shift.end_time) - hm(shift.start_time) + DAY_MIN) % DAY_MIN) || DAY_MIN;

/** This instance of the shift, in epoch ms. A night shift that began
 *  yesterday evening started yesterday. Plant time throughout, whatever
 *  zone the server runs in. */
function shiftWindow(shift, nowMs) {
  const today = istDate(nowMs);
  const crossesMidnight = shift.start_time > shift.end_time;
  const beganYesterday = crossesMidnight && istTime(nowMs) < String(shift.start_time);
  const startDate = beganYesterday ? istDate(nowMs - DAY_MIN * 60000) : today;
  return shiftOn(shift, startDate);
}

/** The instance of the shift that starts on `date` — the date every report
 *  files a shift under, an overnight shift included. */
function shiftOn(shift, date) {
  const start = atIST(date, shift.start_time);
  return { start, end: start + shiftMinutes(shift) * 60000 };
}

/** The break rows of these shifts. None until migration 028 exists;
 *  `configured` says which. */
async function breakRows(shiftIds, companyId) {
  try {
    const { rows } = await db.query(
      `SELECT shift_id, break_name, to_char(start_time, 'HH24:MI') AS start_time, to_char(end_time, 'HH24:MI') AS end_time
         FROM shift_breaks WHERE shift_id = ANY($1::int[]) AND company_id = $2`, [shiftIds, companyId]);
    return { configured: true, rows };
  } catch (err) {
    if (err.code === '42P01') return { configured: false, rows: [] };   // before 028
    throw err;
  }
}

/** A shift's breaks placed on one instance of it, starting at `start`. */
function placeBreaks(shift, rows, start) {
  const s0 = hm(shift.start_time);
  return rows
    .filter(b => b.shift_id === undefined || b.shift_id === null || Number(b.shift_id) === Number(shift.id))
    .map(b => {
      const off = (hm(b.start_time) - s0 + DAY_MIN) % DAY_MIN;
      const dur = (hm(b.end_time) - hm(b.start_time) + DAY_MIN) % DAY_MIN;
      return { name: b.break_name, from: start + off * 60000, to: start + (off + dur) * 60000 };
    });
}

/**
 * Turn the change points into contiguous periods covering [start, upto].
 * `rows` are the samples where the state changed or the samples had
 * stopped for over a minute (t, st, prev_t in ms); `lastT` the last sample.
 */
function buildSegments(rows, lastT, start, upto) {
  const segs = [];
  const push = (state, from, to) => {
    from = Math.max(from, start); to = Math.min(to, upto);
    if (to <= from) return;
    const prev = segs[segs.length - 1];
    if (prev && prev.state === state && prev.to >= from) { prev.to = Math.max(prev.to, to); return; }
    segs.push({ state, from, to });
  };

  if (!rows.length) { push('OFF', start, upto); return segs; }

  // a first sample within a minute of the start is the state at the start
  let cur = { state: rows[0].st, from: rows[0].t - start <= GAP_MS ? start : rows[0].t };
  if (cur.from > start) push('OFF', start, cur.from);

  for (const r of rows.slice(1)) {
    const stopped = r.prev_t !== null && r.t - r.prev_t > GAP_MS;
    if (stopped) { push(cur.state, cur.from, r.prev_t); push('OFF', r.prev_t, r.t); }
    else push(cur.state, cur.from, r.t);
    cur = { state: r.st, from: r.t };
  }

  // still reporting: the last state runs to now; gone quiet: off since
  if (upto - lastT > GAP_MS) { push(cur.state, cur.from, lastT); push('OFF', lastT, upto); }
  else push(cur.state, cur.from, upto);
  return segs;
}

/** Milliseconds of [from, to] that fall inside [a, b]. */
const overlap = (from, to, a, b) => Math.max(0, Math.min(to, b) - Math.max(from, a));

/**
 * The downtime booked on this machine during [start, upto]: entered by a
 * person, or reported by the machine with a reason code (source
 * 'controller', migration 068 — read through to_jsonb so a database
 * without 068 answers null instead of failing). Clipped to the shift; one
 * still open runs to now.
 */
async function reasonsFor(machineId, companyId, start, upto) {
  const { rows } = await db.query(`
    SELECT (EXTRACT(EPOCH FROM e.started_at) * 1000)::bigint AS from_ms,
           (EXTRACT(EPOCH FROM e.ended_at) * 1000)::bigint AS to_ms,
           r.code, r.name, r.category,
           to_jsonb(e)->>'source' AS source,
           u.username AS entered_by
      FROM downtime_events e
      LEFT JOIN downtime_reasons r ON r.id = e.downtime_reason_id
      LEFT JOIN users u ON u.id = e.entered_by
     WHERE e.company_id = $1 AND e.machine_id = $2
       AND e.started_at < $4 AND (e.ended_at IS NULL OR e.ended_at > $3)
     ORDER BY e.started_at, e.id
     LIMIT 500`, [companyId, machineId, new Date(start), new Date(upto)]);
  return joinRepeats(rows.map(r => {
    const open = r.to_ms === null;
    const from = Math.max(Number(r.from_ms), start);
    const to = Math.min(open ? upto : Number(r.to_ms), upto);
    const text = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
    return { from, to, open, code: text(r.code), name: text(r.name), category: text(r.category),
             source: r.source === 'controller' ? 'controller' : 'manual', by: text(r.entered_by) };
  }).filter(r => r.to > r.from));
}

/**
 * One stop, not a row per sample: the machine books its reason code again
 * after any break in its samples, so the same reason resumed within a minute
 * (the timeline's own Off threshold) is one block. Input is in start order.
 */
function joinRepeats(list) {
  const out = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (last && last.code === r.code && last.name === r.name && last.source === r.source && r.from - last.to <= GAP_MS) {
      if (r.to >= last.to) { last.to = r.to; last.open = r.open; }
      continue;
    }
    out.push({ ...r });
  }
  return out;
}

/** [from, to] intervals merged where they touch or overlap. */
function union(list) {
  const out = [];
  for (const { from, to } of [...list].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else out.push({ from, to });
  }
  return out;
}

/**
 * Time on each reason, longest first, and the idle time nobody explained:
 * idle outside every booked reason and every planned break — the stops a
 * supervisor has to ask about. A stop logged without a reason explains
 * nothing, so it counts toward neither.
 */
function reasonTotals(segments, reasons, breaks) {
  const named = reasons.filter(r => r.name || r.code);
  const byReason = new Map();
  for (const r of named) {
    const key = `${r.code ?? ''}|${r.name ?? ''}`;
    const hit = byReason.get(key) || { code: r.code, name: r.name, category: r.category, ms: 0, count: 0 };
    hit.ms += r.to - r.from; hit.count += 1;
    byReason.set(key, hit);
  }
  const covered = union([...named, ...breaks]);
  let unexplained = 0;
  for (const s of segments) {
    if (s.state !== 'IDLE') continue;
    unexplained += (s.to - s.from) - covered.reduce((n, c) => n + overlap(s.from, s.to, c.from, c.to), 0);
  }
  return { reasons: [...byReason.values()].sort((a, b) => b.ms - a.ms), idle_without_reason: Math.max(0, unexplained) };
}

/* ── the alarms the machine named ─────────────────────────────────────── */

/** What the collector writes when the controller names no alarm (or wrote before it named them). */
const NO_ALARM_NAME = /^(unspecified|alarm)$/i;
const ALARM_SINCE_DAYS = 7;

/**
 * An alarm as people read it: its code ("SV0401"), its name ("SERVO V-READY
 * OFF") and any further text the controller sent. A name or code too long for
 * its column was kept whole in the message ("Alarm type: …" / "Alarm code: …").
 * With no name, the controller's own text is the name.
 */
function alarmText(row) {
  const clean = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
  let code = clean(row.alarm_code);
  let name = clean(row.alarm_type);
  const rest = [];
  for (const line of String(row.message ?? '').split('\n')) {
    const l = line.trim();
    if (!l) continue;
    if (l.startsWith('Alarm type: ')) name = clean(l.slice(12)) || name;
    else if (l.startsWith('Alarm code: ')) code = clean(l.slice(12)) || code;
    else rest.push(l);
  }
  if (name && NO_ALARM_NAME.test(name)) name = null;
  let detail = rest.join(' · ') || null;
  if (!name && detail) { name = detail; detail = null; }
  if (detail && name && detail.toLowerCase() === name.toLowerCase()) detail = null;
  return { code, name, detail, severity: clean(row.severity)?.toUpperCase() ?? null };
}

/**
 * The alarms on this machine that touch [start, upto], a minute either side:
 * one machine_alarms row per alarm the controller reported, opened when it
 * appeared and closed when it cleared (an open one runs to now). Only those
 * raised in the week before: a row open for longer is all but always one the
 * collector never saw clear, and would name every later Alarm period.
 */
async function alarmsFor(machineId, companyId, start, upto) {
  const { rows } = await db.query(`
    SELECT (EXTRACT(EPOCH FROM a.started_at) * 1000)::bigint AS from_ms,
           (EXTRACT(EPOCH FROM a.ended_at) * 1000)::bigint AS to_ms,
           a.alarm_code, a.alarm_type, a.message, a.severity
      FROM machine_alarms a
     WHERE a.company_id = $1 AND a.machine_id = $2
       AND a.started_at < $4::timestamptz
       AND a.started_at > $3::timestamptz - INTERVAL '${ALARM_SINCE_DAYS} days'
       AND (a.ended_at IS NULL OR a.ended_at > $3::timestamptz)
     ORDER BY a.started_at, a.id
     LIMIT 1000`, [companyId, machineId, new Date(start - GAP_MS), new Date(upto + GAP_MS)]);
  return rows.map(r => {
    const open = r.to_ms === null;
    const from = Number(r.from_ms);
    // still on: to now (a controller clock a little ahead can start it after now)
    return { from, to: open ? Math.max(upto, from) : Number(r.to_ms), open, ...alarmText(r) };
  }).filter(a => a.to >= a.from);
}

const alarmKey = a => `${a.code ?? ''}|${a.name ?? ''}`;

/** The same alarm raised again within a minute is one alarm (a controller that flickers). Input in start order. */
function joinAlarmRepeats(list) {
  const out = [];
  const lastOf = new Map();
  for (const a of list) {
    const last = lastOf.get(alarmKey(a));
    if (last && a.from - last.to <= GAP_MS) {
      if (a.to >= last.to) { last.to = a.to; last.open = a.open; }
      continue;
    }
    const copy = { ...a };
    out.push(copy);
    lastOf.set(alarmKey(a), copy);
  }
  return out;
}

/** Does an alarm belong to [from, to]? Its times are the controller's clock and the
 *  bar's the time its samples arrived (a Fanuc's come ~15 s late): a minute either side. */
const alarmNear = (a, from, to) => a.from - GAP_MS < to && a.to + GAP_MS > from;

/**
 * Each Alarm period of the bar, with the alarms named in it, first raised
 * first. Outside an Alarm period an alarm names nothing: a row left open
 * while the machine was switched off does not paint its Off hours. The same
 * alarm twice in one period is listed once, from its first start to its last
 * end. A period with none was in alarm without the machine saying which.
 */
function alarmPeriods(segments, alarms) {
  const named = alarms.filter(a => a.code || a.name);
  const out = [];
  for (const s of segments) {
    if (s.state !== 'ALARM') continue;
    const list = [];
    for (const a of named) {
      if (!alarmNear(a, s.from, s.to)) continue;
      const same = list.find(x => alarmKey(x) === alarmKey(a));
      if (same) {
        same.from = Math.min(same.from, a.from);
        if (a.to >= same.to) { same.to = a.to; same.open = a.open; }
        continue;
      }
      list.push({ code: a.code, name: a.name, detail: a.detail, severity: a.severity, from: a.from, to: a.to, open: a.open });
    }
    out.push({ from: s.from, to: s.to, alarms: list });
  }
  return out;
}

/**
 * The time in alarm with each alarm on, longest first, and how many times it
 * was raised in an Alarm period; and the time in alarm with no alarm named.
 * Several alarms on at once each count that time. The time is the alarm's own
 * (at most the controller clock's few seconds short), never the minute either
 * side it is matched by.
 */
function alarmTotals(segments, alarms, periods) {
  const inAlarm = segments.filter(s => s.state === 'ALARM');
  const byAlarm = new Map();
  for (const a of alarms) {
    if (!(a.code || a.name) || !inAlarm.some(s => alarmNear(a, s.from, s.to))) continue;
    const hit = byAlarm.get(alarmKey(a)) || { code: a.code, name: a.name, severity: a.severity, spans: [], count: 0 };
    hit.count += 1;
    hit.spans.push({ from: a.from, to: a.to });
    byAlarm.set(alarmKey(a), hit);
  }
  const list = [...byAlarm.values()].map(({ spans, ...hit }) => {
    const on = union(spans);
    const ms = inAlarm.reduce((n, s) => n + on.reduce((m, c) => m + overlap(s.from, s.to, c.from, c.to), 0), 0);
    return { ...hit, ms };
  }).sort((a, b) => b.ms - a.ms || b.count - a.count);
  const unnamed = periods.filter(p => !p.alarms.length).reduce((n, p) => n + (p.to - p.from), 0);
  return { alarms: list, alarm_unnamed: unnamed };
}

/** The hours' recorded output — the parts the jobs are credited with. */
async function producedHours(machineId, companyId, start, upto, shiftId) {
  const params = [companyId, machineId, new Date(start), new Date(upto)];
  let shiftSql = '';
  if (shiftId) { params.push(shiftId); shiftSql = 'AND shift_id = $5'; }
  const { rows } = await db.query(`
    SELECT (EXTRACT(EPOCH FROM hour_start) * 1000)::bigint AS h, SUM(produced_qty)::int AS produced
      FROM production_hourly
     WHERE company_id = $1 AND machine_id = $2
       AND hour_start < $4 AND hour_start + INTERVAL '1 hour' > $3
       ${shiftSql}
     GROUP BY hour_start
     ORDER BY hour_start`, params);
  return rows.map(r => ({ start: Number(r.h), produced: Number(r.produced) || 0 }));
}

const httpId = (value, name) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw httpError(`${name} must be a positive integer`, 400);
  return n;
};

/** The machine, if this company (and the person's plant) can see it. */
async function machineVisible(id, companyId) {
  const { rows } = await db.query(
    `SELECT id FROM machines WHERE id = $1 AND company_id = $2${plantSql('id')}`, [id, companyId]);
  return rows.length > 0;
}

const shiftOut = ({ shift, start, end }) => ({
  // the name people know the shift by; the code only when no name was entered
  id: shift.id, code: shift.shift_code, name: shiftLabel(shift),
  start, end, break_minutes: shift.break_minutes
});

/** The machine's Running / Idle / Alarm / Off periods over [start, upto]. */
async function stateSegments(id, start, upto) {
  const [changes, last] = await Promise.all([
    db.query(`
      WITH s AS (
        SELECT received_at AS t,
               CASE WHEN alarm THEN 'ALARM'
                    WHEN UPPER(machine_status) IN ('RUN', 'RUNNING', 'CUTTING') THEN 'RUNNING'
                    ELSE 'IDLE' END AS st
          FROM telemetry_raw
         WHERE machine_id = $1 AND received_at >= $2 AND received_at <= $3
      ), c AS (
        SELECT t, st, LAG(st) OVER w AS prev_st, LAG(t) OVER w AS prev_t
          FROM s WINDOW w AS (ORDER BY t)
      )
      SELECT (EXTRACT(EPOCH FROM t) * 1000)::bigint AS t, st,
             (EXTRACT(EPOCH FROM prev_t) * 1000)::bigint AS prev_t
        FROM c
       WHERE prev_st IS DISTINCT FROM st OR t - prev_t > INTERVAL '60 seconds'
       ORDER BY t`,
      [id, new Date(start), new Date(upto)]),
    db.query(`
      SELECT (EXTRACT(EPOCH FROM MAX(received_at)) * 1000)::bigint AS last
        FROM telemetry_raw
       WHERE machine_id = $1 AND received_at >= $2 AND received_at <= $3`,
      [id, new Date(start), new Date(upto)])
  ]);
  const rows = changes.rows.map(r => ({ t: Number(r.t), st: r.st, prev_t: r.prev_t === null ? null : Number(r.prev_t) }));
  return buildSegments(rows, Number(last.rows[0]?.last) || start, start, upto);
}

/**
 * The bar for one machine over [start, end), drawn up to now: its periods,
 * the breaks of the shifts it covers, the reasons booked, the jobs that ran
 * and what each made. `instances`: the shifts in the window, each placed
 * ({ shift, start, end }); `shiftId` narrows the output read to one shift.
 */
async function draw(id, companyId, { start, end, nowMs, instances, shiftId }) {
  const upto = Math.min(nowMs, end);

  const [segments, breakSet, reasons, jobs, hours, alarmRows] = await Promise.all([
    stateSegments(id, start, upto),
    breakRows(instances.map(i => i.shift.id), companyId),
    reasonsFor(id, companyId, start, upto),
    jobRuns(id, companyId, start, upto),
    producedHours(id, companyId, start, upto, shiftId),
    alarmsFor(id, companyId, start, upto)
  ]);

  const breaks = instances
    .flatMap(i => placeBreaks(i.shift, breakSet.rows, i.start))
    .filter(b => b.to > start && b.from < end)
    .sort((a, b) => a.from - b.from);

  const totals = { elapsed: upto - start, RUNNING: 0, IDLE: 0, ALARM: 0, OFF: 0, breaks: 0 };
  for (const s of segments) totals[s.state] += s.to - s.from;
  for (const b of union(breaks)) totals.breaks += overlap(b.from, b.to, start, upto);
  const why = reasonTotals(segments, reasons, breaks);
  const made = jobParts(jobs, hours, segments, start, upto);
  const raised = joinAlarmRepeats(alarmRows);
  const alarms = alarmPeriods(segments, raised);
  const which = alarmTotals(segments, raised, alarms);

  return {
    segments,
    breaks,
    breaks_configured: breakSet.configured,
    reasons,
    jobs: made.jobs,
    alarms,
    totals: {
      ...totals, reasons: why.reasons, idle_without_reason: why.idle_without_reason,
      parts: made.total, parts_without_job: made.without_job,
      alarms: which.alarms, alarm_unnamed: which.alarm_unnamed
    }
  };
}

/** The machine page: the shift running now. */
exports.machineTimeline = async (machineId, companyId, nowMs = Date.now()) => {
  const id = httpId(machineId, 'machine_id');
  if (!(await machineVisible(id, companyId))) return null;

  const shift = await currentShift(companyId);
  if (!shift) return { shift: null, now: nowMs, segments: [], breaks: [], breaks_configured: true, alarms: [], totals: null };

  const instance = { shift, ...shiftWindow(shift, nowMs) };
  const { start, end } = instance;
  return {
    shift: shiftOut(instance),
    window: { kind: 'shift', date: istDate(start), start, end },
    shifts: [shiftOut(instance)],
    now: nowMs,
    live: true,
    upcoming: false,
    ...(await draw(id, companyId, { start, end, nowMs, instances: [instance], shiftId: shift.id }))
  };
};

/**
 * The Charts page: one shift as it ran on `date`, or — with no shift — the
 * whole production day: from the first shift's start to the last one's end,
 * the same day the hourly chart beside it counts (a night shift belongs to
 * the date it started). With no shifts set up, the calendar day.
 * A shift still running is drawn up to now; one not started yet is empty.
 */
exports.historyTimeline = async ({ machineId, companyId, date, shiftId, nowMs = Date.now() }) => {
  const id = httpId(machineId, 'machine_id');
  const day = parseDate(date);
  const sid = shiftId === undefined || shiftId === null || shiftId === '' ? null : httpId(shiftId, 'shift_id');
  if (!(await machineVisible(id, companyId))) return null;

  let instances;
  if (sid) {
    const { rows } = await db.query(`
      SELECT id, shift_code, shift_name, start_time, end_time, break_minutes
        FROM shifts
       WHERE id = $1 AND company_id = $2${sharedEntityPlantSql('shifts')}`, [sid, companyId]);
    if (!rows.length) throw httpError('Shift not found', 404);
    instances = [{ shift: rows[0], ...shiftOn(rows[0], day) }];
  } else {
    const { rows } = await db.query(`
      SELECT id, shift_code, shift_name, start_time, end_time, break_minutes
        FROM shifts
       WHERE company_id = $1 AND is_active = true${sharedEntityPlantSql('shifts')}
       ORDER BY start_time, id`, [companyId]);
    instances = rows.map(shift => ({ shift, ...shiftOn(shift, day) }));
  }

  const start = instances.length ? Math.min(...instances.map(i => i.start)) : atIST(day, '00:00:00');
  const end = instances.length ? Math.max(...instances.map(i => i.end)) : start + DAY_MIN * 60000;
  const head = {
    shift: sid ? shiftOut(instances[0]) : null,
    window: { kind: sid ? 'shift' : 'day', date: day, start, end },
    shifts: instances.sort((a, b) => a.start - b.start).map(shiftOut),
    now: nowMs
  };

  if (nowMs <= start) {
    return { ...head, live: false, upcoming: true, segments: [], breaks: [], breaks_configured: true,
             reasons: [], jobs: [], alarms: [], totals: null };
  }
  return { ...head, live: nowMs < end, upcoming: false,
           ...(await draw(id, companyId, { start, end, nowMs, instances, shiftId: sid })) };
};

/**
 * What a machine made in one shift on `date`, and how much of it each job
 * made — the same split the Shift Timeline's jobs table shows (8 Dec 2026),
 * so the Quality page holds rejects to the figures people see there (10 Dec
 * 2026, the user: "for one component, only as many rejected and rework parts
 * as it made"). Every hour of the shift's recorded output is counted, so
 * `total` is the Quality page's own "produced"; `without_job` is what was
 * made while no job was on record. A shift not started yet has made nothing.
 */
exports.shiftParts = async ({ machineId, companyId, shiftId, date, nowMs = Date.now() }) => {
  const { rows } = await db.query(`
    SELECT id, start_time, end_time
      FROM shifts
     WHERE id = $1 AND company_id = $2${sharedEntityPlantSql('shifts')}`, [shiftId, companyId]);
  if (!rows.length) throw httpError('Shift not found', 404);
  const { start, end } = shiftOn(rows[0], date);
  const upto = Math.min(nowMs, end);
  if (upto <= start) return { started: false, live: false, start, end, total: 0, without_job: 0, jobs: [] };

  const [segments, jobs, hours] = await Promise.all([
    stateSegments(machineId, start, upto),
    jobRuns(machineId, companyId, start, upto),
    // the whole shift's hours, as the Quality page sums them; any past now is made with no job
    producedHours(machineId, companyId, start, end, rows[0].id)
  ]);
  const made = jobParts(jobs, hours, segments, start, upto);
  return { started: true, live: nowMs < end, start, end, total: made.total, without_job: made.without_job, jobs: made.jobs };
};

exports._internal = { buildSegments, shiftWindow, shiftOn, placeBreaks, reasonTotals, union, joinRepeats,
  alarmText, joinAlarmRepeats, alarmPeriods, alarmTotals };
