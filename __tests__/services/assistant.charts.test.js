/*
 * Charts in the assistant's answers (30 Nov 2026, the user: "any chart
 * question — show the data as a chart; customers ask for it"). The model only
 * names what to draw; every value comes from what the read returned.
 */
const charts = require('../../src/assistant/assistant.charts');

const production = {
  report: 'Production', period: { from: '2026-10-20', to: '2026-10-22' }, filters: { machine: null, shift: 'Morning' },
  totals: { parts: 65 },
  by_machine: [{ name: 'VMC - 12 - F', parts: 40, run_hours: 0.83, idle_hours: 0.17 }, { name: 'VMC - 13 - M', parts: 25, run_hours: 0.5, idle_hours: 0.5 }],
  by_shift: [{ name: 'Morning', parts: 65, run_hours: 1.33, idle_hours: 0.67 }],
  by_day: [{ day: '20-Oct', parts: 20 }, { day: '21-Oct', parts: 0 }, { day: '22-Oct', parts: 45 }]
};
const read = (n, tool, data) => ({ read: n, tool, data, source: { report: `${data.report} report` } });
const oee = (period, rows) => ({ report: 'OEE', period, filters: {}, overall: { oee_pct: 61.2, availability_pct: 80, performance_pct: 78, quality_pct: 98 }, machines: rows });

test('each read lists what can be drawn from it — only sets with figures', () => {
  expect(charts.menuFor('production_report', production)).toEqual(['by_day.parts', 'by_machine.parts', 'by_machine.run_hours',
    'by_machine.idle_hours', 'by_shift.parts', 'by_shift.run_hours', 'by_shift.idle_hours']);
  expect(charts.menuFor('machine_status', { running: 2, idle: 0, alarm: 1, offline: 0, unknown: 0 })).toEqual(['states']);
  expect(charts.menuFor('maintenance_status', { by_status: {}, by_priority: { HIGH: 2 } })).toEqual(['by_priority']);
  expect(charts.menuFor('company_details', { company_name: 'S AND T' })).toEqual([]);
  expect(charts.menuFor('production_report', { report: 'Production', records: 0 })).toEqual([]);
});

test('a bar of one figure: the read\'s own values and names, a title and period from the server', () => {
  const chart = charts.build({ type: 'bar', series: [{ read: 1, data: 'by_machine.parts' }] }, [read(1, 'production_report', production)]);
  expect(chart).toEqual({
    type: 'bar', title: 'Parts by machine', by: 'machine', subtitle: '20 Oct – 22 Oct 2026 · Morning', unit: 'pcs',
    categories: ['VMC - 12 - F', 'VMC - 13 - M'], series: [{ name: 'Parts', values: [40, 25] }], source: 'Production report'
  });
});

test('two periods of one figure, side by side: one category list, values in their places, named as the reply named them', () => {
  const reads = [
    read(1, 'oee_report', oee({ from: '2026-10-20', to: '2026-10-22' }, [{ name: 'VMC - 12 - F', oee_pct: 70 }, { name: 'HMC - 7 - F', oee_pct: 50 }])),
    read(2, 'oee_report', oee({ from: '2026-10-13', to: '2026-10-19' }, [{ name: 'HMC - 7 - F', oee_pct: 55.5 }, { name: 'VMC - 1 - F', oee_pct: 40 }]))
  ];
  const chart = charts.build({ type: 'bar', series: [{ read: 1, data: 'machines.oee_pct', name: 'This week' }, { read: 2, data: 'machines.oee_pct', name: 'Last week' }] }, reads);
  expect(chart).toMatchObject({
    title: 'OEE by machine', unit: '%', subtitle: '',
    categories: ['VMC - 12 - F', 'HMC - 7 - F', 'VMC - 1 - F'],
    series: [{ name: 'This week', values: [70, 50, null] }, { name: 'Last week', values: [null, 55.5, 40] }]
  });
  // unnamed, the periods tell them apart
  expect(charts.build({ type: 'bar', series: [{ read: 1, data: 'machines.oee_pct' }, { read: 2, data: 'machines.oee_pct' }] }, reads).series
    .map(s => s.name)).toEqual(['20 Oct – 22 Oct 2026', '13 Oct – 19 Oct 2026']);
});

test('anything not read for this question draws nothing', () => {
  const reads = [read(1, 'production_report', production)];
  for (const spec of [
    { type: 'bar', series: [{ read: 2, data: 'by_machine.parts' }] },          // no such read
    { type: 'bar', series: [{ read: 1, data: 'by_machine.oee_pct' }] },        // not a figure of that set
    { type: 'bar', series: [{ read: 1, data: 'by_operator.parts' }] },         // no such set
    { type: 'bar', series: [] }, null, 'by_machine.parts'
  ]) expect(charts.build(spec, reads)).toBeNull();
});

test('a series that does not fit the first — another unit, or other names — is left off', () => {
  const chart = charts.build({ type: 'bar', series: [{ read: 1, data: 'by_machine.parts' }, { read: 1, data: 'by_machine.run_hours' },
    { read: 1, data: 'by_shift.parts' }] }, [read(1, 'production_report', production)]);
  expect(chart.series).toEqual([{ name: 'Parts', values: [40, 25] }]);
});

test('the type follows the data: a line only over days or hours, a donut only for one whole', () => {
  const reads = [read(1, 'production_report', production), read(2, 'machine_status', { report: 'Live', running: 2, idle: 0, alarm: 1, offline: 0, unknown: 0 })];
  expect(charts.build({ type: 'line', series: [{ read: 1, data: 'by_day.parts' }] }, reads)).toMatchObject({
    type: 'line', categories: ['20-Oct', '21-Oct', '22-Oct'], series: [{ values: [20, 0, 45] }] });
  expect(charts.build({ type: 'line', series: [{ read: 1, data: 'by_machine.parts' }] }, reads).type).toBe('bar');
  expect(charts.build({ type: 'donut', series: [{ read: 2, data: 'states' }] }, reads)).toMatchObject({
    type: 'donut', title: 'Machines by state', categories: ['Running', 'Idle', 'In alarm', 'Offline', 'Unknown'], series: [{ values: [2, 0, 1, 0, 0] }] });
});

test('labels as people read them: a day, an hour', () => {
  expect(charts.labelOf('2026-10-22', 'day')).toBe('22 Oct');
  expect(charts.labelOf(7, 'hour')).toBe('07:00');
  expect(charts.labelOf('VMC - 12 - F', 'machine')).toBe('VMC - 12 - F');
  expect(charts.periodText({ from: '2026-12-30', to: '2027-01-02' })).toBe('30 Dec 2026 – 2 Jan 2027');
});

test('asked for a chart and none named: the most fitting is drawn — a trend as a line', () => {
  expect(charts.wantsChart('Show production as a chart')).toBe(true);
  expect(charts.wantsChart('How many parts today?')).toBe(false);
  const reads = [read(1, 'production_report', production)];
  expect(charts.fallback(reads, 'Production trend this week')).toMatchObject({ type: 'line', title: 'Parts by day' });
  expect(charts.fallback(reads, 'Show production as a chart')).toMatchObject({ type: 'bar', title: 'Parts by machine' });
  expect(charts.fallback([read(1, 'company_details', { company_name: 'S AND T' })], 'chart it')).toBeNull();
});
