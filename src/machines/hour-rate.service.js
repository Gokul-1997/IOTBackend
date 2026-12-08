/**
 * Machine Hour Rates — the page of its own (8 Dec 2026, the user: "Energy and
 * Machine hour rate separate pages; super admin shows or hides each for a
 * company; taking one away must not affect the other").
 *
 * The rates were edited on the Energy "Tariff & Rates" page, which only a
 * company with Energy could open, and saved one machine at a time through
 * the machines API. They now have their own permission (page:hour-rates),
 * their own list and one save for every machine changed — all or none.
 */
const pool = require('../db');
const { cleanHourRate } = require('./hour-rate');
const { idOrNull } = require('../lib/plant-scope');
const { machineOrder } = require('../lib/machine-order');

/** More machines than any company has: a save of more is not one person's edit. */
const MAX_RATES_PER_SAVE = 2000;

const bad = message => ({ status: 400, message });

/** Every active machine of the company (of the user's plant, for a plant user), with its rate. */
exports.listHourRates = async (req) => {
  const { rows } = await pool.query(
    `SELECT m.id, m.machine_serial_no, m.model, m.hour_rate
       FROM machines m
      WHERE m.company_id = $1 AND m.is_active = TRUE AND ($2::int IS NULL OR m.plant_id = $2)
      ORDER BY ${machineOrder('m.machine_serial_no')}, m.id`,
    [req.user.company_id, req.user.plant_id ?? null]
  );
  return rows.map(r => ({ id: r.id, machine_serial_no: r.machine_serial_no, model: r.model,
                          hour_rate: r.hour_rate === null || r.hour_rate === undefined ? null : Number(r.hour_rate) }));
};

/**
 * body.rates: [{ id, hour_rate }], hour_rate null or blank for "not set".
 * Every rate is checked before anything is written; then all are saved in
 * one transaction, or none is (a machine not found undoes the rest).
 */
exports.saveHourRates = async (req) => {
  const list = req.body?.rates;
  if (!Array.isArray(list) || !list.length) throw bad('Send the hour rates to save: each machine with its rate.');
  if (list.length > MAX_RATES_PER_SAVE) throw bad(`At most ${MAX_RATES_PER_SAVE} machines can be saved at once.`);
  const ids = [], rates = [], seen = new Set();
  list.forEach((item, k) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw bad(`Row ${k + 1}: a machine and its rate are needed.`);
    let id;
    try { id = idOrNull(item.id, 'Machine'); } catch { id = null; }
    if (!id) throw bad(`Row ${k + 1}: the machine is not valid.`);
    if (seen.has(id)) throw bad('A machine is listed twice. Send each machine once.');
    seen.add(id);
    ids.push(id);
    rates.push(cleanHourRate(item.hour_rate));
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE machines m SET hour_rate = v.rate
         FROM unnest($1::int[], $2::numeric[]) AS v(id, rate)
        WHERE m.id = v.id AND m.company_id = $3 AND ($4::int IS NULL OR m.plant_id = $4)
        RETURNING m.id, m.machine_serial_no, m.model, m.hour_rate`,
      [ids, rates, req.user.company_id, req.user.plant_id ?? null]
    );
    if (rows.length !== ids.length) {
      throw { status: 404, message: 'A machine was not found: it may have been removed. Reload the page and try again.' };
    }
    await client.query('COMMIT');
    return rows.map(r => ({ id: r.id, machine_serial_no: r.machine_serial_no, model: r.model,
                            hour_rate: r.hour_rate === null || r.hour_rate === undefined ? null : Number(r.hour_rate) }));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};
