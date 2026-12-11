const db = require('../db');
const { plantSql, entityPlantSql, sharedEntityPlantSql } = require('../lib/read-scope');
const { fleetPage } = require('./fleet-page');
const { machineOrder } = require('../lib/machine-order');
const energyStore = require('./energy-store');
const { getLegacyMachineEnergy } = require('./legacy-machine-energy');
const { shiftLabel } = require('../lib/shift-label');
const { shiftTarget } = require('../lib/shift-target');

/** Return a Date whose .getFullYear/.getHours/… reflect IST, regardless of server TZ */
function nowIST() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
}

/** Format a JS Date (assumed IST-local) as 'YYYY-MM-DD' */
function toDateStr(d) {
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function timeToMinutes(t) {
  const [h, m, s = 0] = t.split(':').map(Number);
  return h * 60 + m + s / 60;
}

function calculateDuration(startMin, endMin) {
  if (startMin === endMin) return 1440; // 24h shift
  if (endMin > startMin) return endMin - startMin;
  return (1440 - startMin) + endMin; // night shift
}

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Number(totalSeconds || 0));
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

// This controller value has no agreed reason-code or duration mapping yet.
// Preserve a real numeric zero and leave missing/nonfinite values unknown.
function controllerDowntimeValue(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** One downtime event as the machine page shows it beside "Idle". */
function lastDowntimeOf(row) {
  const text = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const when = v => (v == null ? null : new Date(v).toISOString());
  const name = text(row.name);
  return {
    reason: name ? { code: text(row.code), name, category: text(row.category) } : null,
    started_at: when(row.started_at),
    ended_at: when(row.ended_at),
    source: row.source === 'controller' ? 'controller' : 'manual',
    entered_by: text(row.entered_by)
  };
}

async function reportedComponents(companyId, plantId, machineIds) {
  const { rows } = await db.query(`
    SELECT s.machine_id, s.device_time, s.details, verified.sample AS setting_cycle,
           c.id AS component_id, c.part_name, c.part_number, c.operation_number, c.target,
           EXTRACT(EPOCH FROM c.cycle_time) AS cycle_time_seconds, c.multiplication_factor
      FROM machine_component_state s
      JOIN machines m ON m.id = s.machine_id AND m.company_id = s.company_id
        AND m.plant_id IS NOT DISTINCT FROM s.plant_id
      LEFT JOIN LATERAL (
        SELECT candidate.*
          FROM (
            SELECT c.id, c.part_name, c.part_number, c.operation_number, c.target, c.cycle_time, c.multiplication_factor,
                   COUNT(*) OVER () AS matches
              FROM components c
             WHERE c.company_id = s.company_id AND c.machine_id = s.machine_id
               AND lower(btrim(c.part_number)) = lower(btrim(s.details->>'part_number'))
               AND (NULLIF(btrim(s.details->>'operation_number'), '') IS NULL
                    OR lower(btrim(c.operation_number)) = lower(btrim(s.details->>'operation_number')))
          ) candidate
         WHERE candidate.id = s.component_id OR candidate.matches = 1
         LIMIT 1
      ) c ON TRUE
      LEFT JOIN LATERAL (
        SELECT candidate.sample
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(s.details->'observed_cycle_samples') = 'array'
               THEN s.details->'observed_cycle_samples' ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS candidate(sample, position)
        WHERE EXISTS (
          SELECT 1
          FROM downtime_events e
          JOIN downtime_reasons r ON r.id = e.downtime_reason_id
            AND (r.company_id = s.company_id OR r.company_id IS NULL)
          WHERE e.company_id = s.company_id AND e.machine_id = s.machine_id AND e.source = 'controller'
            AND e.controller_reason_code = candidate.sample->>'observed_cycle_reason_code'
            AND (e.shift_id IS NULL OR e.shift_id::text = candidate.sample->>'observed_cycle_shift_id')
            AND LOWER(REGEXP_REPLACE(BTRIM(r.name), '[[:space:]_-]+', '', 'g')) IN ('setting', 'setup')
            AND e.ended_at = to_timestamp(CASE
              WHEN (candidate.sample->>'observed_cycle_started_at') ~ '^[0-9]{1,11}$'
              THEN (candidate.sample->>'observed_cycle_started_at')::double precision END)
            AND e.started_at <= to_timestamp(CASE
              WHEN (candidate.sample->>'observed_cycle_reason_at') ~ '^[0-9]{1,11}$'
              THEN (candidate.sample->>'observed_cycle_reason_at')::double precision END)
        )
        ORDER BY candidate.position
        LIMIT 1
      ) verified ON TRUE
     WHERE s.company_id = $1 AND s.machine_id = ANY($2::int[])
       AND NULLIF(btrim(s.details->>'part_number'), '') IS NOT NULL${entityPlantSql('s', plantId, companyId)}
  `, [companyId, machineIds]);
  return new Map(rows.map(row => [Number(row.machine_id), row]));
}

const partLabel = value => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && !/^(-+|n\/a|unknown)$/i.test(text) ? text : null;
};
const partKey = value => partLabel(value)?.toLowerCase() ?? null;
const positive = (...values) => values.find(value => Number(value) > 0) ?? null;

function liveComponent(job, reported) {
  const details = reported?.details;
  const partNumber = partLabel(details?.part_number);
  // Legacy controller comments can look like names without identifying the part.
  if (!partNumber) return job || {};
  const sameComponent = job?.component_id != null && (reported.component_id != null
    ? reported.component_id === job.component_id
    : partKey(job.part_number) === partKey(partNumber) && partKey(job.operation_number) === partKey(details.operation_number));
  // A previous observation may remain until the controller next reports a change.
  const identityObservedAt = Number(details.identity_observed_at ?? reported.device_time);
  if (!sameComponent && job?.started_at && identityObservedAt > 0 &&
      identityObservedAt * 1000 < new Date(job.started_at).getTime()) return job;
  const assigned = sameComponent ? job : null;
  const sample = reported.setting_cycle;
  const settingCycle = assigned?.started_at &&
    Number(sample?.observed_cycle_reason_at) * 1000 < new Date(assigned.started_at).getTime() ? null : sample;
  const { observed_cycle_samples: _samples, identity_observed_at: _identity, ...publicDetails } = details;
  return {
    part_name: partLabel(reported.part_name) ?? partLabel(assigned?.part_name) ?? partLabel(details.part_name),
    part_number: partLabel(reported.part_number) ?? partLabel(assigned?.part_number) ?? partNumber,
    operation_number: partLabel(reported.operation_number) ?? partLabel(assigned?.operation_number) ?? partLabel(details.operation_number),
    component_id: reported.component_id ?? assigned?.component_id ?? null,
    target_qty: positive(assigned?.target_qty, assigned?.target, details.target, reported.target),
    cycle_time_seconds: positive(assigned?.cycle_time_seconds, details.cycle_time_seconds, reported.cycle_time_seconds),
    multiplication_factor: assigned?.multiplication_factor ?? details.multiplication_factor ?? reported.multiplication_factor ?? null,
    reported_component: publicDetails,
    setting_cycle: settingCycle
  };
}

exports.dashboard = async (plant_id, company_id, pageOptions = null) => {

  const realNow     = new Date();                      // real epoch for comparisons
  const now         = nowIST();                        // IST-local for date/time strings
  const currentTime = now.toTimeString().slice(0, 8);  // always IST

  /* ================= SHIFT ================= */

  const { rows: shiftRows } = await db.query(`
    SELECT id,shift_code,shift_name,start_time,end_time,break_minutes
    FROM shifts
    WHERE company_id=$1${sharedEntityPlantSql('shifts', plant_id, company_id)}
      AND (
        (start_time<end_time AND
         (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time >= start_time AND
         (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time < end_time)
        OR
        (start_time>=end_time AND (
           (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time >= start_time
           OR
           (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time < end_time
        ))
      )
      AND is_active=TRUE
    LIMIT 1
  `, [company_id]);

  const shift = shiftRows[0];

  if (!shift) {
    return {
      shift: null,
      summary: { total: 0, running: 0, idle: 0 },
      ...(pageOptions ? { pagination: { page: pageOptions.page, per_page: pageOptions.perPage, total: 0, total_pages: 1 } } : {}),
      machines: []
    };
  }

  /* ================= SHIFT TIME ================= */

  const today = toDateStr(now);
  let shiftStart;

  if (shift.start_time < shift.end_time) {
    shiftStart = new Date(`${today}T${shift.start_time}+05:30`);
  } else {
    if (currentTime >= shift.start_time) {
      shiftStart = new Date(`${today}T${shift.start_time}+05:30`);
    } else {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      shiftStart = new Date(`${toDateStr(y)}T${shift.start_time}+05:30`);
    }
  }

  const startMin = timeToMinutes(shift.start_time);
  const endMin   = timeToMinutes(shift.end_time);

  const shiftDurationMinutes = calculateDuration(startMin, endMin);

  const shiftEnd = new Date(shiftStart.getTime() + Math.round(shiftDurationMinutes * 60_000));

  const effectiveNow = realNow > shiftEnd ? shiftEnd : realNow;

  const shiftElapsedMinutes =
    Math.max(0, Math.floor((effectiveNow - shiftStart) / 60000));

  const plannedMinutes =
    Math.max(0, shiftDurationMinutes - Number(shift.break_minutes || 0));

  /* ================= MACHINES ================= */

  const pageResult = pageOptions ? await fleetPage(company_id, pageOptions, plant_id) : null;
  const { rows: machines } = pageResult ? { rows: pageResult.machines } : await db.query(`
    SELECT id,machine_serial_no,image_url
    FROM machines
    WHERE company_id=$1${plantSql('id', plant_id, company_id)}
    AND is_active=TRUE
    ORDER BY ${machineOrder('machine_serial_no')}, id
  `, [company_id]);

  const machineIds = machines.map(m => m.id);

  if (!machineIds.length) {
    return {
      shift: {
        shift_code: shift.shift_code,
        shift_name: shiftLabel(shift),     // what every screen shows (7 Dec 2026)
        shiftElapsedMinutes,
        plannedMinutes
      },
      summary: pageResult?.summary || { total: 0, running: 0, idle: 0 },
      ...(pageResult ? { pagination: pageResult.pagination } : {}),
      machines: []
    };
  }

  /* ================= OPERATORS ================= */

  const { rows: operatorRows } = await db.query(`
    SELECT DISTINCT ON (oma.machine_id)
      oma.machine_id,
      o.operator_name,
      o.photo_url
    FROM operator_machine_assignments oma
    JOIN operator_shift_assignments osa
      ON osa.operator_id=oma.operator_id
     AND osa.shift_id=$1
     AND osa.is_active=TRUE
    JOIN operators o
      ON o.id=oma.operator_id
     AND o.is_active=TRUE
    WHERE oma.machine_id=ANY($2)
      AND oma.is_active=TRUE
    -- two operators on one machine and shift: the latest assignment, as on the machine page
    ORDER BY oma.machine_id, oma.id DESC
  `, [shift.id, machineIds]);

  const operatorMap = {};
  operatorRows.forEach(r => {
    operatorMap[r.machine_id] = r;
  });

  /* ================= CURRENT JOB ================= */

  const { rows: jobRows } = await db.query(`
    SELECT j.machine_id, COALESCE(NULLIF(btrim(c.part_name), ''), j.part_name) AS part_name,
           j.component_id, c.part_number, c.operation_number, j.target_qty, j.started_at,
           COALESCE(j.cycle_time_seconds, EXTRACT(EPOCH FROM c.cycle_time)) AS cycle_time_seconds,
           c.multiplication_factor
    FROM machine_current_job j
    LEFT JOIN components c ON c.id = j.component_id AND c.company_id = j.company_id AND c.machine_id = j.machine_id
    WHERE j.machine_id=ANY($1)
    AND j.company_id=$2
    AND j.is_active=TRUE
  `, [machineIds, company_id]);

  const jobMap = {};
  jobRows.forEach(r => {
    jobMap[r.machine_id] = r;
  });
  const reported = await reportedComponents(company_id, plant_id, machineIds);

  /* ================= PRODUCTION ================= */
  /*
   * FIX: shift_id alone repeats every day (same shift runs
   * daily with the same id). Without a date filter, SUM()
   * accumulates across ALL days for that shift — giving
   * inflated run_seconds / produced_qty totals.
   *
   * We add hour_start >= shiftStart AND hour_start < shiftEnd
   * to pin the query to THIS shift instance only.
   *
   * ⚠️  If your date column is named differently, change
   *     "hour_start" below to match:
   *       • created_at   → most common
   *       • hour_start    → if you store the hour bucket
   *       • shift_date   → if you store the date separately
   */

  const { rows: prodRows } = await db.query(`
    SELECT
      machine_id,
      SUM(run_seconds)  AS run_seconds,
      SUM(idle_seconds) AS idle_seconds,
      SUM(produced_qty) AS produced_qty
    FROM production_hourly
    WHERE machine_id = ANY($1)
      AND shift_id   = $2
      AND company_id = $5
      AND hour_start >= $3::timestamptz - INTERVAL '1 hour'
      AND hour_start + INTERVAL '1 hour' > $3::timestamptz
      AND hour_start < LEAST($4::timestamptz, $6::timestamptz)
    GROUP BY machine_id
  `, [machineIds, shift.id, shiftStart, shiftEnd, company_id, realNow]);

  const prodMap = {};
  prodRows.forEach(r => {
    prodMap[r.machine_id] = {
      run_seconds:  Number(r.run_seconds  || 0),
      idle_seconds: Number(r.idle_seconds || 0),
      produced_qty: Number(r.produced_qty || 0)
    };
  });

  /* ================= LIVE STATUS ================= */
  /*
   * Only need the latest telemetry row per machine for:
   *   - machine_status  (RUNNING / IDLE)
   *   - alarm           (boolean)
   *   - received_at     (freshness → online/offline detection)
   *
   * Parts count comes from production_hourly (prodMap) which is
   * computed by the MQTT processor with proper delta logic that
   * handles counter resets, connection drops, and stale counters.
   * telemetry_raw's raw parts_count is unreliable for shift totals
   * because connection drops cause false resets and inflated counts.
   */

  /*
   * The received_at bound is load-bearing. telemetry_raw is a Timescale
   * hypertable with ~180 chunks over months of data; with no time predicate
   * the planner cannot prune chunks even when an indexed lookup returns one row.
   * Measured against production, the same shape of query on the factory
   * dashboard had not finished after 227 seconds; bounded it returns in ~20ms.
   *
   * An hour is far wider than the 60s OFFLINE_THRESHOLD used below, so it
   * cannot change any machine's computed status: a machine with no row in the
   * last hour falls out of liveMap, `live` becomes {}, receivedAtSec stays 0
   * and the status is already OFFLINE — which is exactly what it would have
   * been with the full history. Do not remove it.
   */
  const { rows: liveRows } = pageResult
    ? { rows: machines.map(m => ({ ...m, machine_id: m.id })) }
    : await db.query(`
    SELECT target.machine_id, latest.machine_status, latest.alarm, latest.received_at
    FROM unnest($1::int[]) AS target(machine_id)
    CROSS JOIN LATERAL (
      SELECT machine_status, alarm, received_at
      FROM telemetry_raw
      WHERE machine_id = target.machine_id
        AND company_id = $2
        AND received_at > NOW() - INTERVAL '1 hour'
        AND received_at <= NOW()
      ORDER BY received_at DESC
      LIMIT 1
    ) latest
  `, [machineIds, company_id]);

  const liveMap = {};
  liveRows.forEach(r => {
    liveMap[r.machine_id] = r;
  });

  /* ================= BUILD RESPONSE ================= */

  let total   = 0;
  let running = 0;
  let idle    = 0;

  const machinesList = [];

  for (const m of machines) {

    const live = liveMap[m.id] || {};
    const prod = prodMap[m.id] || {};
    const job  = liveComponent(jobMap[m.id], reported.get(Number(m.id)));

    const rawStatus     = (live.machine_status || '').toUpperCase();
    const alarm         = !!live.alarm; // handles boolean true, integer 1, string "true"

    const nowSec        = Math.floor(Date.now() / 1000);
    // received_at is TIMESTAMPTZ → JS Date; convert to epoch seconds
    const receivedAtSec = live.received_at
      ? Math.floor(new Date(live.received_at).getTime() / 1000)
      : 0;

    const OFFLINE_THRESHOLD = 60; // 60s — tolerate brief network gaps in industrial environments
    const freshDiff = receivedAtSec ? (nowSec - receivedAtSec) : null;

    let status = 'OFFLINE';

    if (receivedAtSec) {
      if (freshDiff < 0 || freshDiff > OFFLINE_THRESHOLD) {
        status = 'OFFLINE';
      } else if (['RUN', 'RUNNING', 'CUTTING'].includes(rawStatus)) {
        status = 'RUNNING';
      } else {
        status = 'IDLE';
      }
    }

    if (status === 'RUNNING') running++;
    else if (status === 'IDLE') idle++;

    total++;

    /* ===== REALTIME SECONDS ===== */

    let runSeconds  = Number(prod.run_seconds  || 0);
    let idleSeconds = Number(prod.idle_seconds || 0);

    if (receivedAtSec && freshDiff >= 0 && freshDiff <= 15) {
      if (status === 'RUNNING') {
        runSeconds  += freshDiff;
      } else if (status === 'IDLE') {
        idleSeconds += freshDiff;
      }
    }

    const maxSeconds = shiftElapsedMinutes * 60;

    // If production_hourly over-accumulated (small per-message overcounts add up),
    // scale BOTH run and idle proportionally so they sum to shift-elapsed.
    // Previously we capped run then forced idle = max - run, which made idle=0
    // whenever raw run >= maxSeconds — masking actual idle time on the card.
    const totalSeconds = runSeconds + idleSeconds;
    if (totalSeconds > maxSeconds && totalSeconds > 0) {
      const scale = maxSeconds / totalSeconds;
      runSeconds  = Math.floor(runSeconds  * scale);
      idleSeconds = Math.floor(idleSeconds * scale);
    } else {
      runSeconds  = Math.min(runSeconds,  maxSeconds);
      idleSeconds = Math.min(idleSeconds, maxSeconds);
    }

    const runMinutes  = Math.floor(runSeconds  / 60);
    const idleMinutes = Math.floor(idleSeconds / 60);

    const runTime  = formatDuration(runSeconds);
    const idleTime = formatDuration(idleSeconds);

    /* ================= UTILIZATION ================= */
    /*
     * Utilization = achieved_qty / target_qty × 100
     *
     * Example: 12hr shift, 1hr break → plannedMinutes=660
     *   achieved=35, target=60 → utilization = 35/60×100 = 58.33%
     *
     * The target is saved for the job or estimated from scheduled production time.
     * achieved comes from parts_count (machine shift counter).
     *
     * FALLBACK: if no target is set (target=0), fall back to
     * time-based utilization: runMinutes / plannedMinutes × 100
     */

    /* ================= ACHIEVED QTY ================= */
    /*
     * Use production_hourly.produced_qty as the single source of truth.
     * The MQTT processor computes deltas with proper handling for:
     *   - Counter resets (machine power cycle)
     *   - Connection drops (stale counter recovery)
     *   - Absolute counters (non-resetting)
     *
     * This matches what charts and reports show — one consistent value.
     */

    // Recorded rollup quantities are already the production unit used by
    // reports and charts. Editing today's component must not rewrite them.
    const achieved = Math.max(0, Number(prod.produced_qty || 0));

    /* ================= UTILIZATION ================= */

    const targetPlan = shiftTarget(job, {
      shiftId: shift.id, from: shiftStart, to: shiftEnd, breakMinutes: shift.break_minutes
    });
    const target = targetPlan.quantity ?? 0;

    const _rawUtil = target > 0
      ? (achieved * 100) / target
      : plannedMinutes > 0
        ? (Math.min(runSeconds / 60, shiftElapsedMinutes) * 100) / plannedMinutes
        : 0;

    const utilization = Number(Math.min(_rawUtil, 100).toFixed(2));

    machinesList.push({
      machine_id:        m.id,
      machine_serial_no: m.machine_serial_no,
      image_url:         m.image_url,

      operator_name: operatorMap[m.id]?.operator_name || '--',
      // the operator's photo beside the name (3 Dec 2026, the user: "operator photo added but the dashboard shows the name, not the photo")
      operator_photo_url: operatorMap[m.id]?.photo_url || null,

      part_name:    job.part_name    || null,
      component_id: job.component_id || null,
      // "Part No" on the card and on the machine page alike (the user, 25 Oct 2026)
      part_number:  job.part_number  || null,
      reported_component: job.reported_component || null,

      status,
      alarm,
      received_at: receivedAtSec || null,

      run_minutes:  runMinutes,
      idle_minutes: idleMinutes,

      run_time:  runTime,
      idle_time: idleTime,

      produced_qty: prod.produced_qty || 0,

      utilization,

      target_qty: target,
      target_basis: targetPlan.basis,

      achieved_qty: achieved
    });
  }

  return {
    shift: {
      shift_code: shift.shift_code,
      shift_name: shiftLabel(shift),       // what every screen shows (7 Dec 2026)
      shiftElapsedMinutes,
      plannedMinutes
    },
    summary: pageResult?.summary || { total, running, idle },
    ...(pageResult ? { pagination: pageResult.pagination } : {}),
    machines: machinesList
  };
};

exports.machineDetail = async (plantId, machineId, companyId) => {

  try {

    /* ================= MACHINE ================= */

    const { rows: machineRows } = await db.query(`
      SELECT id, machine_serial_no, image_url
      FROM machines
      WHERE id = $1 AND company_id = $2${plantSql('id', plantId, companyId)}
    `, [machineId, companyId]);
 
    if (!machineRows.length) return null;
 
    const machine = machineRows[0];
 
    /* ================= CURRENT SHIFT ================= */
 
    const { rows: shiftRows } = await db.query(`
      SELECT id, shift_code, shift_name, start_time, end_time, break_minutes
      FROM shifts
      WHERE company_id = $1${sharedEntityPlantSql('shifts', plantId, companyId)}
      AND is_active = true
      AND (
        (start_time < end_time AND
         (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time >= start_time AND
         (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time < end_time)
        OR
        (start_time >= end_time AND
         (
           (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time >= start_time
           OR
           (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::time < end_time
         ))
      )
      LIMIT 1
    `, [companyId]);

    const shift = shiftRows[0] || null;
 
    /* ── Compute shiftStart / shiftEnd for date-scoped queries ── */
    let detailShiftStart = null;
    let detailShiftEnd   = null;
 
    if (shift) {
      const nowD         = nowIST();
      const todayD       = toDateStr(nowD);
      const currentTimeD = nowD.toTimeString().slice(0, 8);
 
      if (shift.start_time < shift.end_time) {
        detailShiftStart = new Date(`${todayD}T${shift.start_time}+05:30`);
      } else {
        if (currentTimeD >= shift.start_time) {
          detailShiftStart = new Date(`${todayD}T${shift.start_time}+05:30`);
        } else {
          const yd = new Date(nowD);
          yd.setDate(yd.getDate() - 1);
          detailShiftStart = new Date(`${toDateStr(yd)}T${shift.start_time}+05:30`);
        }
      }
 
      const startMinD = timeToMinutes(shift.start_time);
      const endMinD   = timeToMinutes(shift.end_time);
      const durationD = calculateDuration(startMinD, endMinD);
 
      detailShiftEnd = new Date(detailShiftStart.getTime() + Math.round(durationD * 60_000));
    }
 
    /* ================= OPERATOR ================= */
 
    const { rows: operatorRows } = await db.query(`
      SELECT o.operator_name, o.operator_code, o.photo_url
      FROM operator_machine_assignments a
      JOIN operator_shift_assignments osa
        ON osa.operator_id = a.operator_id
       AND osa.shift_id = $2
       AND osa.is_active = TRUE
      JOIN operators o ON o.id = a.operator_id
        AND o.is_active = TRUE
      WHERE a.machine_id = $1
        AND a.is_active = TRUE
      ORDER BY a.id DESC          -- the latest assignment, as the Live Dashboard picks it
      LIMIT 1
    `, [machineId, shift?.id]);
 
    const operator = operatorRows[0] || null;
 
    /* ================= CURRENT JOB + COMPONENT ================= */
    /*
     * FIX: use machine_current_job → components (same as dashboard)
     * The old query hit components directly by machine_id + date range
     * which returned a different row (target:2 instead of target:60).
     * Dashboard correctly joins machine_current_job → components via
     * component_id — machineDetail now does the same.
     */
 
    const { rows: jobDetailRows } = await db.query(`
      SELECT
        COALESCE(NULLIF(btrim(c.part_name), ''), j.part_name) AS part_name,
        j.component_id,
        c.part_number,
        c.operation_number,
        c.cycle_time,
        j.started_at,
        COALESCE(j.cycle_time_seconds, EXTRACT(EPOCH FROM c.cycle_time)) AS cycle_time_seconds,
        j.target_qty AS target,
        COALESCE(c.multiplication_factor, 1) AS multiplication_factor
      FROM machine_current_job j
      LEFT JOIN components c ON c.id = j.component_id AND c.company_id = j.company_id AND c.machine_id = j.machine_id
      WHERE j.machine_id = $1 AND j.company_id = $2
        AND j.is_active = TRUE
      LIMIT 1
    `, [machineId, companyId]);

    const component = jobDetailRows[0] || null;
    const reported = await reportedComponents(companyId, plantId, [machineId]);
    const shownPart = liveComponent(component, reported.get(Number(machineId)));
 
    /* ================= PRODUCTION ================= */
 
    let runSeconds          = 0;
    let idleSeconds         = 0;
    let manualSeconds       = 0;
    let producedQty         = 0;

    if (shift) {
 
      /* FIX: scope to today's shift only — shift_id repeats daily */
      const { rows: prodRows } = await db.query(`
        SELECT
          COALESCE(SUM(run_seconds),0)    AS run_seconds,
          COALESCE(SUM(idle_seconds),0)   AS idle_seconds,
          COALESCE(SUM(manual_seconds),0) AS manual_seconds,
          COALESCE(SUM(produced_qty),0)   AS produced_qty
        FROM production_hourly
        WHERE machine_id = $1
          AND shift_id   = $2
          AND company_id = $5
          AND hour_start >= $3::timestamptz - INTERVAL '1 hour'
          AND hour_start + INTERVAL '1 hour' > $3::timestamptz
          AND hour_start < LEAST($4::timestamptz, $6::timestamptz)
      `, [machineId, shift.id, detailShiftStart, detailShiftEnd, companyId, new Date()]);
 
      const prod = prodRows[0] || {};
 
      runSeconds    = Number(prod.run_seconds    || 0);
      idleSeconds   = Number(prod.idle_seconds   || 0);
      manualSeconds  = Number(prod.manual_seconds || 0);
      producedQty    = Number(prod.produced_qty   || 0);

    }

    /* Energy can arrive separately from machine status, and an unchanged
       counter may stay quiet for hours. Read it independently. Consumption
       uses accepted consecutive intervals, with the Energy dashboard's
       reset and impossible-rise guards; latest minus first would fabricate
       consumption after a reset or one bad reading. */
    const canonicalEnergy = await energyStore.enabled(companyId);
    const energyAsOf = new Date();
    const measuredEnergy = canonicalEnergy
      ? await energyStore.machineEnergy({ companyId, machineId, start: detailShiftStart,
        end: detailShiftEnd, asOf: energyAsOf })
      : await getLegacyMachineEnergy({ companyId, machineId, start: detailShiftStart,
        end: detailShiftEnd, asOf: energyAsOf });
    const currentEnergy = measuredEnergy.total_energy == null ? null : Number(measuredEnergy.total_energy);
    const shiftEnergyKwh = measuredEnergy.shift_kwh == null ? null : Number(measuredEnergy.shift_kwh);
    const rejectedEnergyIntervals = Number(measuredEnergy.rejected_intervals || 0);
    const energyComplete = measuredEnergy.energy_complete ??
      (Number(measuredEnergy.accepted_intervals || 0) > 0 && rejectedEnergyIntervals === 0);

 
    /* ================= QUALITY ================= */
 
    const { rows: qualityRows } = await db.query(`
      SELECT
        COALESCE(SUM(reject_qty), 0) AS rejected,
        COALESCE(SUM(rework_qty), 0) AS rework
      FROM quality_entries
      WHERE machine_id = $1
        AND shift_id = $2
        AND COALESCE(shift_date, created_at::date) = $3::date
    `, [machineId, shift?.id, detailShiftStart]);
 
    const quality = qualityRows[0] || {};
    const qualityRejected = Number(quality.rejected || 0);
    const qualityRework   = Number(quality.rework   || 0);
    // qualityAccepted is computed after production_hourly totals are known
 
    /* ================= OEE ================= */
 
    // Scope OEE to current shift + current shift-date only.
    // Without this, a newly-started shift shows the previous shift's OEE.
    // If the cron hasn't written a row yet for this shift, return zeros.
    const shiftDateForOee = detailShiftStart
      ? toDateStr(new Date(detailShiftStart.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })))
      : null;

    let oee = {};
    if (shift && shiftDateForOee) {
      const { rows: oeeRows } = await db.query(`
        SELECT availability, performance, quality, oee
        FROM oee_shift_summary
        WHERE machine_id = $1
          AND shift_id   = $2
          AND shift_date::date = $3::date
        LIMIT 1
      `, [machineId, shift.id, shiftDateForOee]);
      oee = oeeRows[0] || {};

      // Fallback for in-progress shift: cron only writes after shift end,
      // so compute OEE on-the-fly using the same formula. This way the
      // dashboard shows live OEE during the shift (refreshes hourly as
      // production_hourly accumulates) and the precomputed row takes over
      // once the shift ends.
      if (!oeeRows.length) {
        const startMinO = timeToMinutes(shift.start_time);
        const endMinO   = timeToMinutes(shift.end_time);
        const shiftDurO = calculateDuration(startMinO, endMinO);
        const plannedSecO = Math.max(1,
          (shiftDurO - Number(shift.break_minutes || 0)) * 60);

        const cycleSecO = component?.cycle_time
          ? (Number(component.cycle_time.hours   || 0) * 3600
           + Number(component.cycle_time.minutes || 0) * 60
           + Number(component.cycle_time.seconds || 0))
          : 0;

        const totalRunO    = Number(runSeconds   || 0);
        const totalQtyO    = Number(producedQty  || 0);
        const acceptedO    = Math.max(0, totalQtyO - qualityRejected - qualityRework);

        const availability = plannedSecO > 0
          ? Math.min(100, (totalRunO / plannedSecO) * 100) : 0;
        const idealQtyO    = cycleSecO > 0 ? totalRunO / cycleSecO : 0;
        const performance  = idealQtyO > 0
          ? Math.min(100, (totalQtyO / idealQtyO) * 100) : 0;
        const qualityPct   = totalQtyO > 0
          ? Math.min(100, (acceptedO / totalQtyO) * 100) : 0;
        const oeePct       = (availability/100) * (performance/100) * (qualityPct/100) * 100;

        oee = {
          availability: Number(availability.toFixed(2)),
          performance:  Number(performance.toFixed(2)),
          quality:      Number(qualityPct.toFixed(2)),
          oee:          Number(oeePct.toFixed(2))
        };
      }
    }
 
    /* ================= LIVE STATUS ================= */
    /*
     * Only need the latest telemetry for status, spindle, feed and alarm.
     * Parts count comes from production_hourly (producedQty) — same as dashboard.
     */

    const { rows: liveRows } = await db.query(`
      SELECT machine_status, spindle_load, feed_rate, received_at, alarm, mode,
             to_jsonb(telemetry_raw)->>'controller_downtime_value' AS controller_downtime_value,
             to_jsonb(telemetry_raw)->>'device_time' AS controller_downtime_observed_at
      FROM telemetry_raw
      WHERE machine_id = $1
        AND company_id = $2
        AND received_at > NOW() - INTERVAL '1 hour'
        AND received_at <= NOW()
      ORDER BY received_at DESC
      LIMIT 1
    `, [machineId, companyId]);

    const live = liveRows[0] || {};

    /* The alarm the controller is in, so the screen can name it. The machine
       list shows an alarm as its own flag beside Running/Idle — a CNC in
       alarm usually stops, so it reads IDLE — but this response dropped the
       flag, and the machine page showed a plain "IDLE" for a machine the list
       was flashing red. Open rows only, newest first; the machine was checked
       against the caller's company above. */
    const { rows: activeAlarms } = await db.query(`
      SELECT alarm_code, alarm_type, message, severity, started_at
        FROM machine_alarms
       WHERE machine_id = $1 AND ended_at IS NULL AND company_id = $2
       ORDER BY started_at DESC
       LIMIT 5
    `, [machineId, companyId]);

    /* The last downtime reason booked on this machine this shift (the last
       12 hours when no shift runs) — the page names it beside "Idle", so a
       stopped machine says why (7 Dec 2026). Entered by a person, or reported
       by the machine with a reason code (source 'controller', migration 068,
       read through to_jsonb so a database without 068 answers null). A stop
       logged without a reason says nothing, so it is passed over. */
    const { rows: downtimeRows } = await db.query(`
      SELECT e.started_at, e.ended_at, r.code, r.name, r.category,
             to_jsonb(e)->>'source' AS source, u.username AS entered_by
        FROM downtime_events e
        JOIN downtime_reasons r ON r.id = e.downtime_reason_id
        LEFT JOIN users u ON u.id = e.entered_by
       WHERE e.company_id = $1 AND e.machine_id = $2
         AND e.started_at <= NOW()
         AND (e.ended_at IS NULL OR e.ended_at > $3)
       ORDER BY e.started_at DESC, e.id DESC
       LIMIT 1
    `, [companyId, machineId, detailShiftStart || new Date(Date.now() - 12 * 3600 * 1000)]);
    const lastDowntime = downtimeRows[0] ? lastDowntimeOf(downtimeRows[0]) : null;

    /* ================= ACCEPTED QTY ================= */
    /*
     * Use production_hourly.produced_qty as the source — same as dashboard.
     * The MQTT processor handles counter resets, connection drops, and
     * stale counters properly via delta logic.
     */
    /* ================= REALTIME SECONDS (same logic as dashboard) ================= */
    /*
     * production_hourly is written in hourly batches — the current open hour
     * has no row yet.  Add seconds elapsed since last telemetry so the times
     * match the dashboard card in real time.
     * freshDiff guard (<=15 s) prevents adding stale time when offline.
     */

    const nowRT          = new Date(); // real epoch — correct for comparisons
    const effectiveNowRT = (detailShiftEnd && nowRT > detailShiftEnd) ? detailShiftEnd : nowRT;
    const shiftElapsedRT = detailShiftStart
      ? Math.max(0, Math.floor((effectiveNowRT - detailShiftStart) / 60000))
      : 0;
    const maxSecondsRT   = shiftElapsedRT * 60;

    // received_at is TIMESTAMPTZ → JS Date; convert to epoch seconds
    const receivedAtRT   = live.received_at
      ? Math.floor(new Date(live.received_at).getTime() / 1000)
      : 0;
    const nowSecRT       = Math.floor(Date.now() / 1000);
    const freshDiffRT    = receivedAtRT ? (nowSecRT - receivedAtRT) : null;

    const OFFLINE_THRESHOLD_RT = 60; // seconds — same as dashboard

    const rawStatus  = (live.machine_status || '').toUpperCase();
    const isOnline   = receivedAtRT && freshDiffRT !== null && freshDiffRT >= 0 && freshDiffRT <= OFFLINE_THRESHOLD_RT;
    const isRunning  = isOnline && ['RUN', 'RUNNING', 'CUTTING'].includes(rawStatus);
    const isIdle     = isOnline && !isRunning && rawStatus !== '';

    // Receipt freshness alone cannot make an old controller reading current.
    // Expose only this packet's value with its real device observation time.
    const downtimeValue = controllerDowntimeValue(live.controller_downtime_value);
    const downtimeObservedAt = controllerDowntimeValue(live.controller_downtime_observed_at);
    const downtimeCurrent = isOnline && downtimeValue !== null && Number.isSafeInteger(downtimeObservedAt)
      && nowSecRT - downtimeObservedAt >= 0 && nowSecRT - downtimeObservedAt <= OFFLINE_THRESHOLD_RT;
    let downtimeReason = null;
    if (downtimeCurrent && Number.isSafeInteger(downtimeValue) && downtimeValue > 0) {
      // the company's own reason codes only, as the Downtime page lists them
      const { rows } = await db.query(`SELECT id, code, name, category FROM downtime_reasons
        WHERE is_active AND company_id=$1 AND BTRIM(code)=$2
        ORDER BY id LIMIT 1`, [companyId, String(downtimeValue)]);
      downtimeReason = rows[0] || null;
    }

    /* Derived status — matches dashboard card logic */
    const detailStatus = !receivedAtRT
      ? 'OFFLINE'
      : freshDiffRT < 0 || freshDiffRT > OFFLINE_THRESHOLD_RT
        ? 'OFFLINE'
        : isRunning ? 'RUNNING' : 'IDLE';

    // Use production_hourly as single source — same as dashboard
    const achievedBase = Math.max(0, producedQty);
    const qualityAccepted = Math.max(0, achievedBase - qualityRejected - qualityRework);

    if (receivedAtRT && freshDiffRT !== null && freshDiffRT >= 0 && freshDiffRT <= OFFLINE_THRESHOLD_RT) {
      if (isRunning) {
        runSeconds  += freshDiffRT;
      } else if (isIdle) {
        idleSeconds += freshDiffRT;
      }
    }

    const totalRT = runSeconds + idleSeconds;
    if (totalRT > maxSecondsRT && totalRT > 0) {
      const scale = maxSecondsRT / totalRT;
      runSeconds  = Math.floor(runSeconds  * scale);
      idleSeconds = Math.floor(idleSeconds * scale);
    } else {
      runSeconds  = Math.min(runSeconds,  maxSecondsRT);
      idleSeconds = Math.min(idleSeconds, maxSecondsRT);
    }

    /* ================= TIME FORMAT ================= */

    const formatDuration = (sec) => {
      sec = Number(sec || 0);
      const h = String(Math.floor(sec / 3600)).padStart(2, '0');
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
      const s = String(sec % 60).padStart(2, '0');
      return `${h}:${m}:${s}`;
    };

    const targetPlan = shiftTarget(shownPart, {
      shiftId: shift?.id, from: detailShiftStart, to: detailShiftEnd, breakMinutes: shift?.break_minutes
    });

    /* ================= RESPONSE ================= */

    return {

      machine: {
        id:    machine.id,
        name:  machine.machine_serial_no,
        image: machine.image_url
      },

      shift: {
        id:         shift?.id || null,
        shift_code: shift?.shift_code || '--',
        // the name people know the shift by — the page shows this, not the code (7 Dec 2026)
        shift_name: shiftLabel(shift)
      },

      operator: {
        operator_name: operator?.operator_name || '--',
        employee_id:   operator?.operator_code || '--',
        photo_url:     operator?.photo_url || null
      },

      job: {
        part_name: shownPart.part_name || '--',
        // part_number from components table; fallback to component_id FK from machine_current_job
        component_id: shownPart.part_number || shownPart.component_id || '--',
        // "Part No" on this page and on the Live Dashboard card alike (the user, 25 Oct 2026)
        part_number:  shownPart.part_number || null,
        target_qty:   targetPlan.quantity ?? 0,
        target_basis: targetPlan.basis,
        reported_component: shownPart.reported_component || null,
        achieved_qty: achievedBase,
        cycle_time: shownPart.reported_component
          ? (shownPart.reported_component.cycle_time_seconds ? { seconds: shownPart.reported_component.cycle_time_seconds } : null)
          : component?.cycle_time || null
      },

      production: {
        run_minutes:    Math.floor(runSeconds    / 60),
        idle_minutes:   Math.floor(idleSeconds   / 60),
        manual_seconds: manualSeconds,
        setup_time:     formatDuration(manualSeconds),
        run_time:       formatDuration(runSeconds),
        idle_time:      formatDuration(idleSeconds)
      },

      quality: {
        accepted: qualityAccepted,
        rejected: qualityRejected
      },
 
      oee: {
        availability: Number(oee.availability || 0),
        performance:  Number(oee.performance  || 0),
        quality:      Number(oee.quality      || 0),
        oee:          Number(oee.oee          || 0)
      },

      power: {
        shift_kwh: shiftEnergyKwh == null ? null : Number(shiftEnergyKwh.toFixed(3)),
        total_kwh: currentEnergy == null ? null : Number(currentEnergy.toFixed(3)),
        energy_complete: energyComplete,
        rejected_intervals: rejectedEnergyIntervals
      },

      live: {
        // Use derived status (same OFFLINE threshold as dashboard card)
        machine_status:  detailStatus,
        // the same rule the machine list uses for its red card
        alarm:           !!live.alarm,
        active_alarms:   activeAlarms,
        controller_downtime_value: downtimeCurrent ? downtimeValue : null,
        controller_downtime_observed_at: downtimeCurrent ? downtimeObservedAt : null,
        controller_downtime_reason: downtimeReason,
        mode:            live?.mode || null,
        spindle_load:    isOnline ? Number(live?.spindle_load || 0) : 0,
        feed_rate:       isOnline ? Number(live?.feed_rate    || 0) : 0,
        // adjusted (reset-offset included); falls back to producedQty when OFFLINE
        parts_count:     achievedBase,
        total_energy:    currentEnergy
      },

      last_downtime: lastDowntime

    };
 
  } catch (err) {
    console.error("Machine detail service error:", err);
    throw err;
  }
};
