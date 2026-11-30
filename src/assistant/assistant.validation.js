/* Check numerical claims against the data actually read in this question.
 * This does not certify prose or diagnose causes: the prompt must still avoid
 * unsupported explanations. Dates, machine names and alarm codes are compared
 * as labels rather than interpreted as measured quantities. */
const NUMBER = /(?<![\p{L}\d])[-+]?\d[\d,]*(?:\.\d+)?(?![\p{L}\d])/gu;
const valueOf = value => typeof value === 'number' && Number.isFinite(value) ? value
  : typeof value === 'string' && /^[-+]?\d+(\.\d+)?$/.test(value) ? Number(value) : null;
const label = key => key.replaceAll('_', ' ').replace(/\bpct\b/g, '%');

/*
 * Dates, times and durations written the way people read them (30 Nov 2026:
 * correct answers were thrown away — "On 22 Oct 2026 the machines made 65
 * parts" failed on 22 and 2026, "as of 11:35 am" on 11 and 35, "1 h 20 min"
 * on 20 — and the person got a raw list of database values instead). They
 * pass when they are the days, times and durations the tools read for this
 * question; an invented date or duration still fails.
 */
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const ORD = '(?:st|nd|rd|th)?';
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const monthNo = name => MONTHS.indexOf(String(name).slice(0, 3).toLowerCase()) + 1;

/** Every day the reads name — their periods day by day, dates in their text — and today. */
function knownDays(evidence, today) {
  const days = new Set(today ? [today] : []);
  const visit = data => {
    if (data == null) return;
    if (typeof data === 'string') {
      for (const m of data.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)) days.add(iso(m[1], m[2], m[3]));
      for (const m of data.matchAll(new RegExp(`\\b(\\d{1,2})\\s+${MONTH}\\s+(\\d{4})`, 'gi'))) days.add(iso(m[3], monthNo(m[2]), m[1]));
    } else if (Array.isArray(data)) data.forEach(visit);
    else if (data instanceof Date) days.add(data.toISOString().slice(0, 10));
    else if (typeof data === 'object') {
      const p = data.period;
      if (p?.from && p?.to && /^\d{4}-\d{2}-\d{2}$/.test(p.from) && /^\d{4}-\d{2}-\d{2}$/.test(p.to)) {
        for (let t = Date.parse(`${p.from}T00:00:00Z`), end = Date.parse(`${p.to}T00:00:00Z`), n = 0; t <= end && n < 400; t += 86_400_000, n++) {
          days.add(new Date(t).toISOString().slice(0, 10));
        }
      }
      Object.values(data).forEach(visit);
    }
  };
  evidence.forEach(item => visit(item.data));
  return days;
}

/** Clock times the reads wrote ("2:05 pm"), as minutes after midnight. */
function knownTimes(evidence) {
  const times = new Set();
  const visit = data => {
    if (typeof data === 'string') {
      for (const m of data.matchAll(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/gi)) times.add(clockMinutes(m[1], m[2], m[3]));
    } else if (Array.isArray(data)) data.forEach(visit);
    else if (data && typeof data === 'object') Object.values(data).forEach(visit);
  };
  evidence.forEach(item => visit(item.data));
  return times;
}
function clockMinutes(h, m, ampm) {
  let hour = Number(h) % 12;
  if (!ampm) hour = Number(h);
  else if (/pm/i.test(ampm)) hour += 12;
  return hour * 60 + Number(m);
}

/** The text with the dates, times and durations the reads support blanked out, so their numbers are not taken as figures. */
function withoutKnownLabels(text, evidence, minutesRead, today) {
  const days = knownDays(evidence, today);
  const sameDay = (d, m, y) => (y ? days.has(iso(y, m, d)) : [...days].some(k => k.slice(5) === iso(2000, m, d).slice(5)));
  let out = String(text);
  // 2026-10-22
  out = out.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (all, y, m, d) => (days.has(iso(y, m, d)) ? ' ' : all));
  // 22 Oct 2026, 22nd October, 22 Oct
  out = out.replace(new RegExp(`\\b(\\d{1,2})${ORD}\\s+(?:of\\s+)?${MONTH}(?:,?\\s+(\\d{4}))?\\b`, 'gi'),
    (all, d, mon, y) => (sameDay(Number(d), monthNo(mon), y) ? ' ' : all));
  // Oct 22, 2026 · October 22
  out = out.replace(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})${ORD}(?:,?\\s+(\\d{4}))?\\b`, 'gi'),
    (all, mon, d, y) => (sameDay(Number(d), monthNo(mon), y) ? ' ' : all));
  // 11:35 am · 14:05
  const times = knownTimes(evidence);
  out = out.replace(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/gi, (all, h, m, ampm) => {
    const asSaid = clockMinutes(h, m, ampm);
    const known = times.has(asSaid) || (!ampm && (times.has(asSaid + 12 * 60) || times.has(asSaid % (12 * 60))));
    return known ? ' ' : all;
  });
  // 1 h 20 min · 2 hours 5 minutes: the same length as a duration read, to the minute
  out = out.replace(/\b(\d+)\s*(?:h|hr|hrs|hour|hours)\b\.?\s*(?:and\s+)?(\d{1,2})\s*(?:m|min|mins|minute|minutes)\b/gi, (all, h, m) => {
    const said = Number(h) * 60 + Number(m);
    return minutesRead.some(v => Math.abs(v - said) <= 1) ? ' ' : all;
  });
  return out;
}

function inspect(text, evidence, { today = null } = {}) {
  const values = [];
  const metrics = [];
  const strings = new Set();
  const series = new Map();
  function visit(data, path = '') {
    if (data == null) return;
    const number = valueOf(data);
    if (number !== null) {
      if (/(^|\.)(id|.*_id)$/.test(path)) return;
      values.push(number); metrics.push({ path, value: number });
      const comparable = path.replace(/\[\d+\]/g, '[]');
      const list = series.get(comparable) || [];
      list.push(number); series.set(comparable, list);
      if (/_hours$/.test(path)) values.push(number * 60, number * 3600);
      if (/_minutes$/.test(path)) values.push(number / 60, number * 60);
      if (/_seconds$/.test(path)) values.push(number / 60, number / 3600);
    } else if (typeof data === 'string') { if (data.length > 1 && /\d/.test(data)) strings.add(data); }
    else if (Array.isArray(data)) data.forEach((v, i) => visit(v, `${path}[${i}]`));
    else if (typeof data === 'object') Object.entries(data).forEach(([k, v]) => visit(v, path ? `${path}.${k}` : k));
  }
  evidence.forEach(item => visit(item.data));
  // Only compare the same aggregate metric across tool reads, never unrelated
  // machine rows or arbitrary numbers that happen to appear in a report.
  for (const [path, list] of series) {
    if (path.includes('[]') || list.length < 2 || list.length > 4) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      for (const delta of [Math.abs(b - a), b - a, a - b]) { values.push(delta); metrics.push({ path, value: delta }); }
      const changes = [
        ...(a !== 0 ? [(b - a) / a * 100, Math.abs((b - a) / a * 100)] : []),
        ...(b !== 0 ? [(a - b) / b * 100, Math.abs((a - b) / b * 100)] : [])
      ];
      for (const value of changes) { values.push(value); metrics.push({ path: `${path}.change_pct`, value }); }
    }
  }
  // One machine's (shift's, reason's) figures in two reads — two periods —
  // may be compared too: "VMC - 12 - F's OEE rose by 3.1 points".
  const entities = entitiesOf(evidence);
  for (const e of entities.values()) {
    for (const d of e.deltas) { values.push(d.value); metrics.push({ path: `entity.${d.key}`, value: d.value }); }
  }
  // every duration read, in minutes, for "1 h 20 min"
  const minutesRead = metrics.flatMap(m => (/_hours$/.test(m.path) ? [m.value * 60]
    : /_minutes$/.test(m.path) ? [m.value] : /_seconds$/.test(m.path) ? [m.value / 60] : []));
  const withoutLabels = line => {
    let out = withoutKnownLabels(String(line), evidence, minutesRead, today);
    for (const value of [...strings].sort((a, b) => b.length - a.length)) {
      out = out.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
    }
    // Numbered instructions are not measurements. Other numbers must be read
    // from the current results, including dates not found in the source labels.
    return out.replace(/^\s*\d+[.)]\s+/gm, '');
  };
  const remaining = withoutLabels(text);
  const claims = [...remaining.matchAll(NUMBER)];
  const unsupported = claims.filter(match => {
    const raw = match[0];
    const candidate = Number(raw.replaceAll(',', ''));
    const decimals = raw.includes('.') ? Math.min(6, raw.split('.')[1].length) : 0;
    const before = remaining.slice(Math.max(0, match.index - 55), match.index);
    const after = remaining.slice(match.index + raw.length);
    let candidates = values;
    if (/^\s*%/.test(after)) {
      const named = before.match(/\b(oee|availability|performance|quality|efficiency|coverage|utili[sz]ation)(?:\s+(?:rate|is|was|of|at))?\s*[:=]?\s*$/i)?.[1]?.toLowerCase();
      candidates = metrics.filter(m => /pct|percent/.test(m.path) && (!named || m.path.toLowerCase().includes(named))).map(m => m.value);
    } else if (/^\s*(pcs\b|parts?\b|pieces\b)/i.test(after)) {
      candidates = metrics.filter(m => /parts|produced|good|reject|quantity|qty/.test(m.path)).map(m => m.value);
    } else if (/^\s*kwh\b/i.test(after)) {
      candidates = metrics.filter(m => /energy|kwh/.test(m.path)).map(m => m.value);
    }
    return !candidates.some(value => Number(value.toFixed(decimals)) === candidate);
  }).map(match => match[0]);

  /*
   * A figure written with a machine, shift or reason must be that one's
   * (30 Nov 2026, the user: "database data accuracy is very important").
   * "VMC - 12 - F made 25 parts" passed while VMC - 13 - M made the 25: the
   * number was in the read, only not this machine's. A line naming one or
   * more of them may use their own figures and the read's totals — never
   * another machine's.
   */
  // the read's totals — not a row's figure, nor one machine's change between reads
  const aggregates = metrics.filter(m => !m.path.includes('[') && !m.path.startsWith('entity.')).map(m => m.value);
  const misattributed = [];
  if (entities.size) {
    for (const line of String(text).split(/\n|(?<=[.;!?])\s+/)) {
      const lower = line.toLowerCase();
      const named = [...entities.values()].filter(e => lower.includes(e.key));
      if (!named.length) continue;
      const allowed = [...named.flatMap(e => e.values), ...aggregates];
      for (const match of withoutLabels(line).matchAll(NUMBER)) {
        const raw = match[0];
        if (unsupported.includes(raw)) continue;                  // said once is enough
        const candidate = Number(raw.replaceAll(',', ''));
        const decimals = raw.includes('.') ? Math.min(6, raw.split('.')[1].length) : 0;
        if (!allowed.some(value => Number(value.toFixed(decimals)) === candidate)) misattributed.push(raw);
      }
    }
  }
  return { valid: unsupported.length === 0 && misattributed.length === 0, claims: claims.length, unsupported, misattributed };
}

/** What a row is about: a machine, shift, reason or category name. */
const ROW_NAMES = ['name', 'machine', 'shift', 'reason', 'category'];

/**
 * The read's rows by what they are about — every figure of every row naming
 * the same machine (shift, reason), in all reads of this question, with its
 * hours as minutes and its changes between reads. Names under 3 letters
 * (shift codes "A", "B") are left out: they would match ordinary words.
 */
function entitiesOf(evidence) {
  const found = new Map();
  const visit = data => {
    if (Array.isArray(data)) {
      for (const row of data) {
        if (row && typeof row === 'object' && !Array.isArray(row)) {
          const label = ROW_NAMES.map(k => row[k]).find(v => typeof v === 'string' && v.trim().length >= 3);
          if (label) {
            const key = label.trim().toLowerCase();
            const e = found.get(key) || { key, figures: [] };
            for (const [k, v] of Object.entries(row)) {
              const n = valueOf(v);
              if (n !== null && !/(^id$|_id$)/.test(k)) e.figures.push({ key: k, value: n });
            }
            found.set(key, e);
          }
        }
        visit(row);
      }
    } else if (data && typeof data === 'object') Object.values(data).forEach(visit);
  };
  evidence.forEach(item => visit(item.data));
  for (const e of found.values()) {
    const values = e.figures.map(f => f.value);
    for (const f of e.figures) {
      if (/(^|_)hours$/.test(f.key)) values.push(f.value * 60);
      if (/(^|_)minutes$/.test(f.key)) values.push(f.value / 60);
    }
    const byKey = new Map();
    for (const f of e.figures) byKey.set(f.key, [...(byKey.get(f.key) || []), f.value]);
    e.deltas = [];
    for (const [key, list] of byKey) {
      if (list.length < 2 || list.length > 4) continue;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        for (const value of [Math.abs(b - a), b - a, a - b,
          ...(a !== 0 ? [(b - a) / a * 100, Math.abs((b - a) / a * 100)] : []),
          ...(b !== 0 ? [(a - b) / b * 100, Math.abs((a - b) / b * 100)] : [])]) e.deltas.push({ key, value });
      }
    }
    e.values = [...values, ...e.deltas.map(d => d.value)];
  }
  return found;
}

/** A correction uses recorded aggregate values, never the rejected draft. */
function databaseSummary(evidence) {
  const lines = [];
  for (const item of evidence) {
    const data = item.data;
    const aggregate = data?.totals || data?.overall || data?.counts;
    if (!aggregate) continue;
    const facts = Object.entries(aggregate).filter(([key, value]) =>
      valueOf(value) !== null && !/(^id$|_id$)/.test(key)).slice(0, 5);
    if (!facts.length) continue;
    const period = data.period ? ` (${data.period.from} to ${data.period.to})` : '';
    const filter = Object.entries(data.filters || {}).filter(([, v]) => v).map(([, v]) => v).join(', ');
    lines.push(`${data.report || item.source?.report || 'Database records'}${period}${filter ? ` - ${filter}` : ''}:`);
    for (const [key, value] of facts) lines.push(`- ${label(key)}: ${value}`);
    if (lines.length >= 12) break;
  }
  return lines.length ? 'Verified database values:\n' + lines.join('\n') : null;
}

module.exports = { inspect, databaseSummary };
