/*
 * Charts in the assistant's answers (30 Nov 2026, the user: "any chart
 * question — show it as a chart, the data visual; customers ask for it").
 *
 * The model never writes a chart's numbers. Each report read tells the model
 * what can be drawn from it (its "charts": a set and a figure, such as
 * "by_machine.parts"); the reply names the read and the set, and the chart is
 * built here from what that read returned — the database's own values,
 * labelled as the report labels them. A chart naming anything not read for
 * this question is left out; when the person asked for a chart and the reply
 * named none that works, the most fitting one is drawn from what was read.
 */

const METRICS = {
  parts:            { name: 'Parts', unit: 'pcs' },
  run_hours:        { name: 'Run time', unit: 'h' },
  idle_hours:       { name: 'Idle time', unit: 'h' },
  oee_pct:          { name: 'OEE', unit: '%' },
  availability_pct: { name: 'Availability', unit: '%' },
  performance_pct:  { name: 'Performance', unit: '%' },
  quality_pct:      { name: 'Quality', unit: '%' },
  alarms:           { name: 'Alarms', unit: '' },
  critical:         { name: 'Critical alarms', unit: '' },
  hours:            { name: 'Downtime', unit: 'h' },
  events:           { name: 'Events', unit: '' },
  share_pct:        { name: 'Share of downtime', unit: '%' },
  kwh:              { name: 'Energy', unit: 'kWh' },
  cost:             { name: 'Energy cost', unit: data => data.currency || '' },
  kwh_per_part:     { name: 'Energy per part', unit: 'kWh/pc' },
  machines:         { name: 'Machines', unit: '' },
  tickets:          { name: 'Open tickets', unit: '' }
};

/*
 * What each report read can draw.
 *   rows:   a list in the read (path), one bar or point per row, named by `label`
 *   fields: named figures of one part of the read (path; '' is the read itself)
 *   map:    a { name: count } part of the read
 */
const SETS = {
  production_report: {
    by_day:     { kind: 'rows', label: 'day', by: 'day', metrics: ['parts'] },
    by_machine: { kind: 'rows', label: 'name', by: 'machine', metrics: ['parts', 'run_hours', 'idle_hours'] },
    by_shift:   { kind: 'rows', label: 'name', by: 'shift', metrics: ['parts', 'run_hours', 'idle_hours'] }
  },
  oee_report: {
    by_day:   { kind: 'rows', label: 'day', by: 'day', metrics: ['oee_pct', 'availability_pct', 'performance_pct', 'quality_pct', 'parts'] },
    machines: { kind: 'rows', label: 'name', by: 'machine', metrics: ['oee_pct', 'availability_pct', 'performance_pct', 'quality_pct', 'parts'] },
    factors:  { kind: 'fields', path: 'overall', title: 'OEE and its factors', unit: '%',
                fields: { oee_pct: 'OEE', availability_pct: 'Availability', performance_pct: 'Performance', quality_pct: 'Quality' } }
  },
  alarm_summary: {
    by_day:       { kind: 'rows', label: 'day', by: 'day', metrics: ['alarms', 'critical'] },
    by_hour:      { kind: 'rows', label: 'hour', by: 'hour', metrics: ['alarms', 'critical'] },
    top_machines: { kind: 'rows', label: 'name', by: 'machine', metrics: ['alarms', 'critical'] },
    by_shift:     { kind: 'rows', label: 'shift', by: 'shift', metrics: ['alarms', 'critical'] }
  },
  downtime_summary: {
    by_reason:   { kind: 'rows', label: 'reason', by: 'reason', metrics: ['hours', 'events', 'share_pct'] },
    by_category: { kind: 'rows', label: 'category', by: 'category', metrics: ['hours', 'events'] }
  },
  energy_summary: {
    by_day:        { kind: 'rows', label: 'day', by: 'day', metrics: ['kwh', 'cost'] },
    top_consumers: { kind: 'rows', label: 'name', by: 'machine', metrics: ['kwh', 'cost', 'kwh_per_part'] },
    by_shift:      { kind: 'rows', label: 'shift', by: 'shift', metrics: ['kwh', 'run_hours', 'parts'] }
  },
  machine_status: {
    states: { kind: 'fields', path: '', title: 'Machines by state', unit: '', metric: 'machines',
              fields: { running: 'Running', idle: 'Idle', alarm: 'In alarm', offline: 'Offline', unknown: 'Unknown' } }
  },
  maintenance_status: {
    by_status:   { kind: 'map', path: 'by_status', title: 'Open tickets by status', metric: 'tickets' },
    by_priority: { kind: 'map', path: 'by_priority', title: 'Open tickets by priority', metric: 'tickets' }
  }
};

const TYPES = ['bar', 'line', 'donut'];
const MAX_CATEGORIES = 40;
const MAX_SERIES = 4;
const MAX_DONUT = 12;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const valueOf = v => (typeof v === 'number' && Number.isFinite(v) ? v
  : typeof v === 'string' && /^[-+]?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : null);
const at = (data, path) => (path ? path.split('.').reduce((o, k) => (o == null ? o : o[k]), data) : data);
const words = s => String(s).replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase());
const plain = (s, n) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** "2026-10-22" → "22 Oct"; an hour 7 → "07:00"; anything else as the report wrote it. */
function labelOf(value, by) {
  if (by === 'hour' && Number.isInteger(Number(value))) return `${String(Number(value)).padStart(2, '0')}:00`;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ''));
  if (iso) return `${Number(iso[3])} ${MONTHS[Number(iso[2]) - 1]}`;
  return plain(value, 60) || '--';
}

/** "22 Oct 2026", or "20 Oct – 22 Oct 2026". */
function periodText(p) {
  if (!p?.from || !p?.to) return '';
  const day = iso => { const [y, m, d] = iso.split('-').map(Number); return { y, text: `${d} ${MONTHS[m - 1]}` }; };
  const a = day(p.from), b = day(p.to);
  if (p.from === p.to) return `${a.text} ${a.y}`;
  return a.y === b.y ? `${a.text} – ${b.text} ${b.y}` : `${a.text} ${a.y} – ${b.text} ${b.y}`;
}

/** The sets one read can draw — what the model is told, e.g. ["by_machine.parts", "states"]. */
function menuFor(tool, data) {
  const sets = SETS[tool];
  if (!sets || !data) return [];
  const out = [];
  for (const [name, set] of Object.entries(sets)) {
    if (set.kind === 'rows') {
      const rows = at(data, name);
      // a trend needs two points at least
      if (!Array.isArray(rows) || rows.length < (['day', 'hour'].includes(set.by) ? 2 : 1)) continue;
      for (const metric of set.metrics) if (rows.some(r => valueOf(r?.[metric]) !== null)) out.push(`${name}.${metric}`);
    } else {
      const part = at(data, set.path);
      const keys = set.kind === 'fields' ? Object.keys(set.fields) : Object.keys(part || {});
      if (part && keys.some(k => valueOf(part[k]) !== null)) out.push(name);
    }
  }
  return out;
}

/** One series from one read, or null when the read cannot draw it. */
function seriesFrom(read, wanted) {
  const [setName, metric] = String(wanted || '').split('.');
  const set = SETS[read.tool]?.[setName];
  if (!set) return null;
  if (set.kind === 'rows') {
    if (!set.metrics.includes(metric)) return null;
    const rows = at(read.data, setName);
    if (!Array.isArray(rows) || !rows.length) return null;
    const points = rows.slice(0, MAX_CATEGORIES).map(r => ({ label: labelOf(r?.[set.label], set.by), value: valueOf(r?.[metric]) }));
    if (points.every(p => p.value === null)) return null;
    const m = METRICS[metric];
    return { set: setName, by: set.by, metric, name: m.name, unit: typeof m.unit === 'function' ? m.unit(read.data) : m.unit, points };
  }
  const part = at(read.data, set.path);
  if (!part || typeof part !== 'object') return null;
  const entries = set.kind === 'fields'
    ? Object.entries(set.fields).map(([k, label]) => ({ label, value: valueOf(part[k]) }))
    : Object.entries(part).map(([k, v]) => ({ label: words(k), value: valueOf(v) }));
  const points = entries.filter(p => p.value !== null).slice(0, MAX_CATEGORIES);
  if (!points.length) return null;
  const m = METRICS[set.metric] || { name: set.title, unit: set.unit ?? '' };
  return { set: setName, by: set.kind === 'fields' && set.path ? 'factor' : 'state', metric: set.metric || setName,
           name: m.name, unit: set.unit ?? m.unit, title: set.title, points };
}

/**
 * The chart the reply asked for, built from the reads of this question —
 * or null when it names anything they did not read.
 *   spec:  { type, series: [{ read, data, name? }] }  (the reply tool's chart)
 *   reads: [{ read, tool, data, source }]
 */
function build(spec, reads) {
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.series) || !spec.series.length) return null;
  let type = TYPES.includes(spec.type) ? spec.type : 'bar';
  const built = [];
  for (const s of spec.series.slice(0, MAX_SERIES)) {
    const read = reads.find(r => r.read === Number(s?.read));
    const one = read ? seriesFrom(read, s?.data) : null;
    if (!one) continue;
    // series on one chart share one unit and one kind of label (machines with machines)
    if (built.length && (one.unit !== built[0].unit || one.by !== built[0].by)) continue;
    built.push({ ...one, read, label: plain(s?.name, 40) });
  }
  if (!built.length) return null;
  const first = built[0];
  if (type === 'line' && !['day', 'hour'].includes(first.by)) type = 'bar';
  if (type === 'donut' && (built.length > 1 || first.points.length > MAX_DONUT || first.points.some(p => (p.value ?? 0) < 0))) type = 'bar';

  // one category list for every series, in the order the reads gave them
  const categories = [];
  for (const s of built) for (const p of s.points) if (!categories.includes(p.label) && categories.length < MAX_CATEGORIES) categories.push(p.label);
  const periods = [...new Set(built.map(s => periodText(s.read.data?.period)).filter(Boolean))];
  const sameMetric = built.every(s => s.metric === first.metric);
  const series = built.map(s => ({
    // two reads of one figure are told apart by what the reply called them, else by their periods
    name: s.label || (sameMetric && built.length > 1 ? periodText(s.read.data?.period) || s.name : s.name),
    values: categories.map(c => s.points.find(p => p.label === c)?.value ?? null)
  }));
  const metricNames = [...new Set(built.map(s => s.name))];
  const title = first.title && built.length === 1 ? first.title
    : `${metricNames.length > 2 ? `${metricNames.slice(0, -1).join(', ')} and ${metricNames.at(-1)}` : metricNames.join(' and ')} by ${first.by}`;
  const filters = Object.values(first.read.data?.filters || {}).filter(Boolean).map(v => plain(v, 40));
  return {
    type, title: plain(title, 80), by: first.by,
    subtitle: plain([periods.length === 1 ? periods[0] : '', ...filters].filter(Boolean).join(' · '), 120),
    unit: first.unit || '',
    categories, series,
    source: plain(first.read.source?.report || first.read.data?.report || '', 60)
  };
}

/** The person asked to see it drawn: a chart, a graph, a trend… */
const WANTS = /\b(chart|charts|graph|graphs|plot|visual|visuali[sz]e|diagram|pie|donut|trend|trends|bar\s*chart|line\s*chart)\b/i;
const wantsChart = question => WANTS.test(String(question || ''));

/** When the reply named no chart that works: the most fitting one from what was read (the newest read first). */
function fallback(reads, question) {
  const trend = /\b(trend|daily|day\s*by\s*day|per\s*day|each\s*day|over\s*time|hour)/i.test(String(question || ''));
  for (const read of [...reads].reverse()) {
    const menu = menuFor(read.tool, read.data);
    if (!menu.length) continue;
    // a trend when asked for one; else machines, shifts or reasons before days
    const pick = (trend && menu.find(m => /^by_(day|hour)\./.test(m))) || menu.find(m => !/^by_(day|hour)\./.test(m)) || menu[0];
    const set = SETS[read.tool][pick.split('.')[0]];
    const type = set.kind !== 'rows' ? 'donut' : ['day', 'hour'].includes(set.by) ? 'line' : 'bar';
    const chart = build({ type, series: [{ read: read.read, data: pick }] }, reads);
    if (chart) return chart;
  }
  return null;
}

/** The reply tool's chart input, for the model. */
const CHART_INPUT = {
  type: 'object',
  description: 'A chart the app draws from the records you read — never type its values. Leave out when no chart is wanted.',
  properties: {
    type: { type: 'string', enum: TYPES, description: 'line: days or hours; bar: compare machines, shifts or reasons; donut: parts of a whole.' },
    series: {
      type: 'array', minItems: 1, maxItems: MAX_SERIES,
      description: 'What to draw: one entry per line or bar group. To compare periods, one entry per read of the same set.',
      items: {
        type: 'object',
        properties: {
          read: { type: 'integer', description: 'The "read" number of the tool result to draw from.' },
          data: { type: 'string', description: 'One of that result\'s "charts" entries, e.g. "by_machine.parts".' },
          name: { type: 'string', description: 'A short name for this series when comparing, e.g. "This week".' }
        },
        required: ['read', 'data'],
        additionalProperties: false
      }
    }
  },
  required: ['type', 'series'],
  additionalProperties: false
};

module.exports = { SETS, METRICS, menuFor, build, fallback, wantsChart, labelOf, periodText, CHART_INPUT, MAX_CATEGORIES };
