/* Run directly with Node. Only a disposable PostgreSQL Unix socket is used. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Pool } = require('pg');

const pgBin = process.env.REPORT_FIXTURE_PG_BIN || '/opt/homebrew/opt/postgresql@18/bin';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'production-quality-report-'));
const dataDir = path.join(temp, 'data');
const port = 55453;
const plug = (modulePath, exports) => {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

async function run() {
  let started = false;
  let pool;
  try {
    execFileSync(path.join(pgBin, 'initdb'), ['-D', dataDir, '-U', 'report_fixture', '-A', 'trust', '--no-locale']);
    execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', dataDir, '-l', path.join(temp, 'postgres.log'),
      '-o', `-F -k ${temp} -p ${port} -c listen_addresses=''`, '-w', 'start']);
    started = true;
    pool = new Pool({ host: temp, port, user: 'report_fixture', database: 'postgres' });
    plug('../../src/db', pool);
    plug('../../src/dashboard/energy-store', { enabled: async () => false });

    await pool.query(`
      CREATE TABLE machines(id INT, company_id INT, plant_id INT, machine_serial_no TEXT, hour_rate NUMERIC);
      CREATE TABLE shifts(id INT, company_id INT, plant_id INT, shift_name TEXT, shift_code TEXT, start_time TIME, end_time TIME);
      CREATE TABLE operators(id INT, company_id INT, operator_name TEXT);
      CREATE TABLE users(id INT, company_id INT, username TEXT);
      CREATE TABLE operator_machine_assignments(id INT, company_id INT, operator_id INT, machine_id INT,
        assigned_from DATE, assigned_to DATE, is_active BOOL);
      CREATE TABLE operator_shift_assignments(id INT, company_id INT, operator_id INT, shift_id INT,
        effective_from DATE, effective_to DATE);
      CREATE TABLE production_hourly(company_id INT, machine_id INT, shift_id INT, hour_start TIMESTAMPTZ,
        produced_qty INT, run_seconds INT, idle_seconds INT, manual_seconds INT, energy_kwh NUMERIC);
      CREATE TABLE machine_current_job(company_id INT, machine_id INT, component_id INT, part_name TEXT,
        started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, is_active BOOL);
      CREATE TABLE components(id INT, company_id INT, part_name TEXT, part_number TEXT, operation_number TEXT);
      CREATE TABLE quality_entries(id INT, machine_id INT, shift_id INT, shift_date DATE, created_at TIMESTAMPTZ,
        component_id INT, component_name TEXT, entered_by INT, reject_qty INT, rework_qty INT, rejection_reason TEXT, rework_reason TEXT);
      CREATE TABLE downtime_reasons(id INT, name TEXT, category TEXT);
      CREATE TABLE downtime_events(id INT, company_id INT, machine_id INT, shift_id INT, downtime_reason_id INT,
        started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ);
      INSERT INTO machines VALUES (7,4,2,'CNC-07',1000),(8,4,2,'CNC-08',NULL),(9,4,3,'CNC-09',600),(17,5,2,'FOREIGN',900);
      INSERT INTO shifts VALUES (1,4,NULL,'Day Shift','D','08:30','20:30'),(2,4,NULL,'Night Shift','N','20:30','08:30'),
        (3,5,NULL,'Foreign','F','08:30','20:30');
      INSERT INTO operators VALUES (1,4,'Assigned operator'),(2,4,'Second operator'),(3,5,'Foreign operator');
      INSERT INTO users VALUES (1,4,'quality-reviewer'),(2,5,'foreign-recorder');
      INSERT INTO operator_machine_assignments VALUES
        (1,4,1,7,'2026-10-01',NULL,FALSE),(2,4,1,8,'2026-10-01',NULL,FALSE),
        (3,4,1,9,'2026-11-01',NULL,TRUE),(4,4,2,8,'2026-10-01',NULL,TRUE),
        (5,5,3,7,'2026-10-01',NULL,TRUE);
      INSERT INTO operator_shift_assignments VALUES
        (1,4,1,2,'2026-10-01',NULL),(2,4,1,1,'2026-11-01',NULL),
        (3,4,2,2,'2026-10-01',NULL),(4,5,3,2,'2026-10-01',NULL);
      INSERT INTO components VALUES(1,4,'Previous Part','P1','OP10'),(2,4,'Valve Body','P2','OP20'),(3,4,'Cover','P3','OP30');
      INSERT INTO machine_current_job VALUES
        (4,7,1,'Previous Part','2026-10-28 19:30+05:30','2026-10-28 20:30+05:30',FALSE),
        (4,7,2,'Valve Snapshot','2026-10-28 20:30+05:30','2026-10-28 21:30+05:30',FALSE),
        (4,7,3,'','2026-10-28 21:30+05:30',NULL,TRUE),
        (5,7,3,'Foreign job','2026-10-28 20:30+05:30',NULL,TRUE);
      INSERT INTO production_hourly VALUES
        (4,7,2,'2026-10-28 20:00+05:30',4,600,300,0,1.2),
        (4,7,2,'2026-10-28 21:00+05:30',7,1200,600,0,1.8),
        (4,7,2,'2026-10-29 01:00+05:30',11,2100,900,0,2.4),
        (4,7,1,'2026-10-28 20:00+05:30',5,800,600,0,1.5),
        (5,7,2,'2026-10-28 20:00+05:30',9000,1000,500,0,2.0);
      INSERT INTO quality_entries VALUES
        (1,7,2,'2026-10-28','2026-10-29 01:05+05:30',2,'Valve Snapshot',1,3,0,'Diameter',NULL),
        (2,7,2,NULL,'2026-10-28 23:05+05:30',2,NULL,1,0,2,NULL,'Deburr'),
        (3,8,2,'2026-10-28','2026-10-29 02:00+05:30',3,'Cover',2,1,0,'Mark',NULL),
        (4,9,2,'2026-10-28','2026-10-29 02:10+05:30',3,'Cover',1,40,0,'Other plant',NULL),
        (5,17,3,'2026-10-28','2026-10-28 16:00+05:30',NULL,NULL,2,50,0,'Other company',NULL),
        (6,7,2,'2026-10-28','2026-10-29 02:10+05:30',3,'Cover',1,0,0,NULL,NULL);
      INSERT INTO downtime_reasons VALUES (1,'Tool change','PLANNED');
      INSERT INTO downtime_events VALUES
        (1,4,7,2,1,'2026-10-28 20:00+05:30','2026-10-28 21:30+05:30'),
        (2,4,8,2,1,'2026-10-28 21:00+05:30','2026-10-28 21:30+05:30'),
        (3,4,9,2,1,'2026-10-28 21:00+05:30','2026-10-28 21:30+05:30'),
        (4,4,7,1,1,'2026-10-28 20:35+05:30','2026-10-28 21:05+05:30');
    `);
    const reports = require('../../src/reports/report.service');
    const { getRecordedCost } = require('../../src/dashboard/downtime.service');
    const scope = require('../../src/lib/read-scope');
    const day = '2026-10-28';
    const production = await reports.productionData(4, day, day, 7, 2, 1);
    assert.equal(production.summary.total_parts, 22);
    assert.deepEqual(production.rows.map(row => [row.part_name, row.operation_number, row.rejections, row.reworks]), [
      ['Valve Snapshot', 'OP20', 3, 2], ['Cover, Valve Snapshot', 'OP30, OP20', null, null], ['Cover', 'OP30', null, null]
    ]);
    assert.ok(production.rows.every(row => row.operator === 'Assigned operator'));
    const dayShift = await reports.productionData(4, day, day, 7, 1);
    assert.equal(dayShift.rows[0].part_name, 'Previous Part');

    const asPlant = fn => scope.run({ company_id: 4, plant_id: 2, user_type: 'company_user' }, fn);
    const quality = await asPlant(() => reports.qualityData(4, day, day));
    assert.deepEqual(quality.summary, { rejections: 4, reworks: 2 });
    assert.deepEqual(quality.rows.map(row => [row.machine, row.operator, row.recorded_by, row.part_name, row.rejection_reason, row.rework_reason]), [
      ['CNC-07', 'Assigned operator', 'quality-reviewer', 'Valve Snapshot', 'Diameter', null],
      ['CNC-07', 'Assigned operator', 'quality-reviewer', 'Valve Body', null, 'Deburr'],
      ['CNC-08', null, null, 'Cover', 'Mark', null]
    ]);
    const result = await asPlant(() => reports.reportRows('quality', 4, { date_from: day, date_to: day, machine_id: 7, shift_id: 2, operator_id: 1 }));
    assert.deepEqual(result, quality.rows.slice(0, 2));

    const window = { companyId: 4, shiftId: 2, start: '2026-10-28T20:30:00+05:30', end: '2026-10-28T22:30:00+05:30' };
    assert.deepEqual(await asPlant(() => getRecordedCost(window)), {
      downtime_cost: 1000, downtime_cost_machines: { priced: 1, of: 2 }, downtime_unpriced_seconds: 1800
    });
    assert.deepEqual(await asPlant(() => getRecordedCost({ ...window, machineId: 8 })), {
      downtime_cost: null, downtime_cost_machines: { priced: 0, of: 1 }, downtime_unpriced_seconds: 1800
    });
    console.log('PostgreSQL passed production, quality, and downtime cost regression checks.');
  } finally {
    await pool?.end();
    if (started) execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', dataDir, '-m', 'immediate', '-w', 'stop']);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
