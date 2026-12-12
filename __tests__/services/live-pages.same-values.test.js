/*
 * The Live Dashboard card and the machine's own page show the same machine,
 * so they show the same values (25 Oct 2026, the user: the Component ID on
 * the Live Dashboard was not the one on the machine page — "simply show Part
 * No on both"). Both answers carry the component's part number.
 *
 * The mock answers each query by what it asks for, not by position.
 */
const answers = [];
const calls = [];
jest.mock('../../src/db', () => ({
  query: jest.fn(async (text, params) => {
    calls.push({ text, params });
    const hit = answers.find(([re]) => re.test(text));
    return hit ? { rows: hit[1], rowCount: hit[1].length } : { rows: [], rowCount: 0 };
  })
}));

const svc = require('../../src/dashboard/dashboard.service');

const PHOTO = '/api/files/companies/4/images/operators/6b1f8f2e-2b1c-4c1e-9a7a-3f0b9d2c1e44.png';
const LIST_JOB = /FROM machine_current_job j\s+LEFT JOIN components c ON[^\n]+\s+WHERE j\.machine_id=ANY/;
const PAGE_JOB = /FROM machine_current_job j\s+LEFT JOIN components c ON[^\n]+\s+WHERE j\.machine_id = \$1/;

function given(partNumber, activeJob = true) {
  answers.length = 0; calls.length = 0;
  answers.push(
    [/FROM shifts/, [{ id: 1, shift_code: 'DAY', start_time: '00:00:00', end_time: '23:59:59', break_minutes: 0 }]],
    [/SELECT id,machine_serial_no,image_url\s+FROM machines/, [{ id: 25, machine_serial_no: 'HMC - 7 - F', image_url: null }]],
    [/FROM machines\s+WHERE id = \$1 AND company_id = \$2/, [{ id: 25, machine_serial_no: 'HMC - 7 - F', image_url: null }]],
    [/DISTINCT ON \(oma\.machine_id\)/, [{ machine_id: 25, operator_name: 'Bala Murugan', photo_url: PHOTO }]],
    [/SELECT o\.operator_name, o\.operator_code/, [{ operator_name: 'Bala Murugan', operator_code: 'EMP-25', photo_url: PHOTO }]],
    [LIST_JOB, activeJob ? [{ machine_id: 25, part_name: 'Turbine housing', component_id: 7, part_number: partNumber, target_qty: 60 }] : []],
    [PAGE_JOB, activeJob ? [{ part_name: 'Turbine housing', component_id: 7, part_number: partNumber, target: 60, multiplication_factor: 1 }] : []]
  );
}

async function bothPages() {
  const list = await svc.dashboard(null, 4);
  return { card: list.machines.find(m => m.machine_id === 25), page: await svc.machineDetail(null, 25, 4) };
}

test('the card and the machine page carry the same Part No', async () => {
  given('PN-45-1002');
  const { card, page } = await bothPages();
  expect(page.job.part_number).toBe('PN-45-1002');
  expect(card.part_number).toBe(page.job.part_number);
  expect(card.part_name).toBe(page.job.part_name);
  expect(card.operator_name).toBe(page.operator.operator_name);
});

test('both Live views can use the reported component when there is no active job', async () => {
  given(null, false);
  const details = { part_name: 'Valve body', part_number: '00452-A', operation_number: 'OP20' };
  answers.push([/FROM machine_component_state/, [{ machine_id: 25, component_id: 19, details }]]);
  const { card, page } = await bothPages();
  expect(card).toMatchObject({ part_name: 'Valve body', part_number: '00452-A', component_id: 19, target_qty: 0 });
  expect(page.job).toMatchObject({ part_name: 'Valve body', part_number: '00452-A', target_qty: 0, reported_component: details });
  expect(calls.filter(c => /FROM machine_component_state/.test(c.text)).map(c => c.params))
    .toEqual([[4, [25]], [4, [25]]]);
});

test('legacy program comments cannot replace the configured current part or remove its number', async () => {
  given('PN-45-1002');
  answers.push([/FROM machine_component_state/, [{
    machine_id: 25, component_id: null, details: { part_name: 'DIA20X45DEG CH', part_number: null }
  }]]);
  const { card, page } = await bothPages();
  expect(card).toMatchObject({ part_name: 'Turbine housing', part_number: 'PN-45-1002', reported_component: null });
  expect(page.job).toMatchObject({ part_name: 'Turbine housing', part_number: 'PN-45-1002', reported_component: null });
});

test('both Live views apply scheduled breaks once to a verified first-part cycle', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-11T05:00:00Z'));
  try {
    given('PN-45-1002');
    Object.assign(answers[0][1][0], { start_time: '08:00:00', end_time: '16:00:00', break_minutes: 30 });
    const reasonAt = Date.parse('2026-12-11T02:45:00Z') / 1000;
    const setting_cycle = { observed_cycle_reason_at: reasonAt, observed_cycle_started_at: reasonAt + 10,
      observed_cycle_completed_at: reasonAt + 610, observed_cycle_shift_id: 1, observed_cycle_time_seconds: 600 };
    Object.assign(answers.find(([re]) => re === LIST_JOB)[1][0], { target_qty: null, started_at: '2026-12-11T02:40:00Z' });
    Object.assign(answers.find(([re]) => re === PAGE_JOB)[1][0], { target: null, started_at: '2026-12-11T02:40:00Z' });
    const details = { part_number: 'PN-45-1002', observed_cycle_samples: [setting_cycle] };
    const observation = { machine_id: 25, component_id: 7, setting_cycle, details };
    answers.push([/FROM machine_component_state/, [observation]]);
    const expected = { target_qty: 45, target_basis: 'first_cycle_after_setting' };
    const { card, page } = await bothPages();
    expect(card).toMatchObject(expected);
    expect(page.job).toMatchObject(expected);

    observation.setting_cycle = null;
    expect((await bothPages()).card).toMatchObject({ target_qty: 0, target_basis: null });
    details.cycle_time_seconds = 900;
    expect((await bothPages()).page.job).toMatchObject({ target_qty: 30, target_basis: 'standard_cycle' });
    details.target = 67;
    expect((await bothPages()).card).toMatchObject({ target_qty: 67, target_basis: 'configured' });
  } finally {
    jest.useRealTimers();
  }
});

test('a verified sample from yesterday’s shift cannot set today’s target', async () => {
  const { shiftTarget } = require('../../src/lib/shift-target');
  const reasonAt = Date.parse('2026-12-10T02:45:00Z') / 1000;
  const part = { part_number: '00452-A', setting_cycle: {
    observed_cycle_reason_at: reasonAt, observed_cycle_started_at: reasonAt + 10,
    observed_cycle_completed_at: reasonAt + 610, observed_cycle_shift_id: 1, observed_cycle_time_seconds: 600
  } };
  const window = { from: '2026-12-11T08:00:00+05:30', to: '2026-12-11T16:00:00+05:30', shiftId: 1, breakMinutes: 30 };
  expect(shiftTarget(part, window)).toEqual({ quantity: null, basis: null });
  expect(shiftTarget({ ...part, cycle_time_seconds: 600 }, { ...window, breakMinutes: 480 }))
    .toEqual({ quantity: 0, basis: 'standard_cycle' });
});

test('a matching observation keeps the assigned master labels and target', async () => {
  given('00452-A');
  answers.find(([re]) => re === PAGE_JOB)[1][0].cycle_time = { minutes: 10 };
  const details = { part_name: 'A controller label', part_number: '00452-a', operation_number: 'OP20',
    target: 480, cycle_time_seconds: 300 };
  answers.push([/FROM machine_component_state/, [{
    machine_id: 25, component_id: 7, part_name: 'Valve body', part_number: '00452-A', operation_number: 'OP20', details
  }]]);
  const { card, page } = await bothPages();
  expect(card).toMatchObject({ part_name: 'Turbine housing', part_number: '00452-A', target_qty: 60 });
  expect(page.job).toMatchObject({ part_name: 'Turbine housing', part_number: '00452-A', target_qty: 60,
    cycle_time: { minutes: 10 } });
  for (const { text } of calls.filter(c => /FROM machine_component_state/.test(c.text))) {
    expect(text).toContain('c.company_id = s.company_id AND c.machine_id = s.machine_id');
    expect(text).toContain('candidate.id = s.component_id OR candidate.matches = 1');
  }
});

test.each([
  ['older', '2026-12-11T03:58:00.000Z'],
  ['newer', '2026-12-11T04:02:00.000Z'],
  ['undated', null]
])('a conflicting %s observation cannot replace the active job', async (_age, observedAt) => {
  given('PN-45-1002');
  for (const [query, jobs] of answers) {
    if (query === LIST_JOB || query === PAGE_JOB) jobs[0].started_at = '2026-12-11T04:00:00.000Z';
  }
  answers.push([/FROM machine_component_state/, [{
    machine_id: 25, component_id: 19,
    details: { part_name: 'Valve body', part_number: '00452-A', target: 100,
      identity_observed_at: observedAt == null ? null : Date.parse(observedAt) / 1000 }
  }]]);
  const { card, page } = await bothPages();
  expect(card).toMatchObject({ part_name: 'Turbine housing', part_number: 'PN-45-1002', target_qty: 60, reported_component: null });
  expect(page.job).toMatchObject({ part_name: 'Turbine housing', part_number: 'PN-45-1002', target_qty: 60, reported_component: null });
});

/* 3 Dec 2026, the user: "operator photo added but the dashboard shows the name, not the photo". */
test('the card and the machine page carry the operator\u2019s photo with the name; none is null', async () => {
  given('PN-45-1002');
  const { card, page } = await bothPages();
  expect(card.operator_photo_url).toBe(PHOTO);
  expect(page.operator).toEqual({ operator_name: 'Bala Murugan', employee_id: 'EMP-25', photo_url: PHOTO });
  expect(calls.find(c => /DISTINCT ON \(oma\.machine_id\)/.test(c.text)).text).toMatch(/o\.photo_url/);

  answers[3][1] = [{ machine_id: 25, operator_name: 'Bala Murugan', photo_url: null }];
  answers[4][1] = [{ operator_name: 'Bala Murugan', operator_code: 'EMP-25', photo_url: null }];
  const none = await bothPages();
  expect(none.card.operator_photo_url).toBeNull();
  expect(none.page.operator.photo_url).toBeNull();
});

test('a component without a part number has none on either page; component_id stays what each sent before', async () => {
  given(null);
  const { card, page } = await bothPages();
  expect(card.part_number).toBeNull();
  expect(page.job.part_number).toBeNull();
  expect(card.component_id).toBe(7);
  expect(page.job.component_id).toBe(7);        // the mobile app's "Component" reads this, unchanged
  given('PN-45-1002');
  expect((await bothPages()).page.job.component_id).toBe('PN-45-1002');
});

test('the card reads the part number from the job\'s own component, for the machines on the page only', async () => {
  given('PN-45-1002');
  const dashboard = await svc.dashboard(null, 4);
  const jobs = calls.filter(c => /FROM machine_current_job/.test(c.text));
  expect(jobs).toHaveLength(1);
  const [q] = jobs;
  expect(q.text).toMatch(/LEFT JOIN components c ON c\.id = j\.component_id AND c\.company_id = j\.company_id AND c\.machine_id = j\.machine_id/);
  expect(q.params).toEqual([[25], 4]);
  expect(dashboard.machines[0].target_qty).toBe(60);
});

test('two operators on one machine and shift: both pages pick the latest assignment', async () => {
  given('PN-45-1002');
  await bothPages();
  const listQuery = calls.find(c => /DISTINCT ON \(oma\.machine_id\)/.test(c.text));
  const pageQuery = calls.find(c => /SELECT o\.operator_name, o\.operator_code/.test(c.text));
  expect(listQuery.text).toMatch(/ORDER BY oma\.machine_id, oma\.id DESC/);
  expect(pageQuery.text).toMatch(/ORDER BY a\.id DESC/);
});

test('recorded part counts agree on list and detail even when the component multiplier is edited', async () => {
  given('PN-45-1002');
  const component = { machine_id: 25, target: 60, multiplication_factor: 2 };
  const pageJob = answers.find(([re]) => re === PAGE_JOB)[1][0];
  pageJob.multiplication_factor = 2;
  answers.push(
    [/SELECT j\.machine_id, j\.target_qty AS target/, [component]],
    [/FROM production_hourly/, [{ machine_id: 25, produced_qty: 7, run_seconds: 600, idle_seconds: 60 }]]
  );
  const before = await bothPages();
  expect(before.card.produced_qty).toBe(7);
  expect(before.card.achieved_qty).toBe(7);
  expect(before.page.job.achieved_qty).toBe(7);
  expect(before.page.quality.accepted).toBe(7);
  component.multiplication_factor = pageJob.multiplication_factor = 20;
  const after = await bothPages();
  expect(after.card.achieved_qty).toBe(7);
  expect(after.page.job.achieved_qty).toBe(7);
  expect(after.page.quality.accepted).toBe(7);
});

test('list and detail include the first overlapping hour, reject future buckets and enforce source company', async () => {
  given('PN-45-1002');
  await bothPages();
  const rollups = calls.filter(c => /FROM production_hourly/.test(c.text));
  expect(rollups).toHaveLength(2);
  for (const q of rollups) {
    expect(q.text).toContain('AND company_id = $5');
    expect(q.text).toContain("hour_start + INTERVAL '1 hour' > $3::timestamptz");
    expect(q.text).toContain('hour_start < LEAST($4::timestamptz, $6::timestamptz)');
    expect(q.params[4]).toBe(4);
    expect(q.params[5]).toBeInstanceOf(Date);
  }
});

test('live shifts use an exclusive end so adjacent shifts cannot both match the boundary', async () => {
  given('PN-45-1002');
  await bothPages();
  const shifts = calls.filter(c => /FROM shifts/.test(c.text));
  for (const q of shifts) {
    expect(q.text).not.toContain('BETWEEN start_time AND end_time');
    expect(q.text).not.toMatch(/::time <= end_time/);
    expect(q.text).toMatch(/::time < end_time/);
  }
});

test.each([
  ['2026-10-28T07:30:00+05:30','2026-10-27T02:30:00.000Z'],
  ['2026-10-28T08:00:00+05:30','2026-10-28T02:30:00.000Z'],
  ['2026-10-28T23:59:59+05:30','2026-10-28T02:30:00.000Z']
])('a 24 hour live shift at %s starts at %s on both pages', async (clock,start) => {
  jest.useFakeTimers().setSystemTime(new Date(clock));
  try {
    given('PN-45-1002');
    Object.assign(answers[0][1][0],{ start_time:'08:00:00',end_time:'08:00:00' });
    await bothPages();
    const rollups = calls.filter(c => /FROM production_hourly/.test(c.text));
    expect(rollups).toHaveLength(2);
    for (const q of rollups) {
      expect(q.params[2].toISOString()).toBe(start);
      expect(q.params[3]-q.params[2]).toBe(86400000);
    }
  } finally { jest.useRealTimers(); }
});
