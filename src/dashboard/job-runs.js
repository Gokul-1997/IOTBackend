/*
 * The jobs a machine ran in a stretch of time (8 Dec 2026, the user: "same day
 * one machine 2 or 3 components also run — show full flow"). Every job started
 * on a machine is kept in machine_current_job with its start and, once it is
 * stopped or replaced, its end, so the day's sequence of parts is already on
 * record: this reads it back and shares the hour-by-hour output among them.
 */
const db = require('../db');

const HOUR_MS = 3600 * 1000;

/** Milliseconds of [from, to] that fall inside [a, b]. */
const overlap = (from, to, a, b) => Math.max(0, Math.min(to, b) - Math.max(from, a));
const text = v => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * The jobs on the machine during [start, upto], in the order they ran, clipped
 * to that stretch. The standard cycle time is the component's — the one OEE's
 * performance is measured against — or, for a component since deleted, the one
 * the job started with. A job stopped without an end time on record (none are
 * written that way now) is left out rather than guessed.
 */
async function jobRuns(machineId, companyId, start, upto) {
  const { rows } = await db.query(`
    SELECT j.id, j.component_id,
           (EXTRACT(EPOCH FROM j.started_at) * 1000)::bigint AS from_ms,
           (EXTRACT(EPOCH FROM j.ended_at) * 1000)::bigint AS to_ms,
           j.is_active,
           COALESCE(NULLIF(BTRIM(j.part_name), ''), c.part_name) AS part_name,
           c.part_number, c.operation_number,
           COALESCE(EXTRACT(EPOCH FROM c.cycle_time), j.cycle_time_seconds)::float AS standard_seconds
      FROM machine_current_job j
      LEFT JOIN components c ON c.id = j.component_id AND c.company_id = j.company_id
     WHERE j.company_id = $1 AND j.machine_id = $2
       AND j.started_at < $4
       AND (j.ended_at > $3 OR (j.ended_at IS NULL AND j.is_active))
     ORDER BY j.started_at, j.id
     LIMIT 50`, [companyId, machineId, new Date(start), new Date(upto)]);
  return placeJobs(rows, start, upto);
}

/** Rows as read → runs on [start, upto]: an open job runs to upto, and a job
 *  started back-dated over the one before it cuts that one short. */
function placeJobs(rows, start, upto) {
  const runs = rows.map(r => {
    const open = r.to_ms === null || r.to_ms === undefined;
    const seconds = Number(r.standard_seconds);
    return {
      id: Number(r.id),
      // the component the job was started for; null once that component is deleted
      component_id: r.component_id === null || r.component_id === undefined ? null : Number(r.component_id),
      from: Math.max(Number(r.from_ms), start),
      to: Math.min(open ? upto : Number(r.to_ms), upto),
      open,
      part_name: text(r.part_name),
      part_number: text(r.part_number),
      operation_number: text(r.operation_number),
      standard_seconds: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 10) / 10 : null
    };
  });
  for (let k = 0; k + 1 < runs.length; k++) {
    if (runs[k].to > runs[k + 1].from) { runs[k].to = runs[k + 1].from; runs[k].open = false; }
  }
  return runs.filter(r => r.to > r.from);
}

/** Whole parts in proportion to the weights; the remainder to the largest fractions. */
function shareOut(total, weights) {
  const sum = weights.reduce((n, w) => n + w, 0);
  if (!(total > 0) || !(sum > 0)) return weights.map(() => 0);
  const exact = weights.map(w => (total * w) / sum);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((n, v) => n + v, 0);
  const order = exact.map((v, k) => [v - Math.floor(v), k]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, k] of order) { if (left <= 0) break; out[k] += 1; left -= 1; }
  return out;
}

/**
 * Each hour's parts shared among the jobs that ran in it, by the running time
 * each had in that hour — a changeover with the machine idle makes none — and,
 * for an hour with no running time on record, by the time each was on. Parts
 * made with no job on the machine are counted apart. Whole parts: the jobs and
 * `without_job` always add up to the hours' total.
 *
 * `hours`: [{ start, produced }], `segments`: the timeline's periods.
 */
function jobParts(jobs, hours, segments, start, upto) {
  const running = segments.filter(s => s.state === 'RUNNING');
  const runIn = (a, b) => running.reduce((n, s) => n + overlap(s.from, s.to, a, b), 0);
  const parts = jobs.map(() => 0);
  let withoutJob = 0;
  for (const h of hours) {
    const produced = Math.max(0, Math.round(Number(h.produced) || 0));
    const lo = Math.max(h.start, start), hi = Math.min(h.start + HOUR_MS, upto);
    if (!produced) continue;
    if (!(hi > lo)) { withoutJob += produced; continue; }
    let weights = jobs.map(j => runIn(Math.max(lo, j.from), Math.min(hi, j.to)));
    let rest = runIn(lo, hi) - weights.reduce((n, w) => n + w, 0);
    if (weights.reduce((n, w) => n + w, 0) + rest <= 0) {
      weights = jobs.map(j => overlap(j.from, j.to, lo, hi));
      rest = (hi - lo) - weights.reduce((n, w) => n + w, 0);
    }
    const shares = shareOut(produced, [...weights, Math.max(0, rest)]);
    shares.slice(0, jobs.length).forEach((n, k) => { parts[k] += n; });
    withoutJob += shares[jobs.length];
  }
  const runMs = jobs.map(j => runIn(j.from, j.to));
  return {
    jobs: jobs.map((j, k) => ({
      ...j,
      parts: parts[k],
      run_ms: runMs[k],
      // running time per part; none without both
      avg_cycle_seconds: parts[k] > 0 && runMs[k] > 0 ? Math.round((runMs[k] / 1000 / parts[k]) * 10) / 10 : null
    })),
    without_job: withoutJob,
    total: hours.reduce((n, h) => n + Math.max(0, Math.round(Number(h.produced) || 0)), 0)
  };
}

/** The job that was on the machine for most of [a, b], or null. */
function jobFor(jobs, a, b) {
  let best = null, most = 0;
  for (const j of jobs) {
    const t = overlap(j.from, j.to, a, b);
    if (t > most) { most = t; best = j; }
  }
  return best;
}

module.exports = { jobRuns, jobParts, jobFor, _internal: { placeJobs, shareOut, overlap } };
