/**
 * Phase 2 · Screen 4 — the periodic-maintenance engine.
 *
 * Screen 3's engine watches alarms; this one watches the calendar. A
 * schedule says "grease the ways every week"; when that week comes round
 * the engine raises a ticket and moves the schedule on to the next
 * occurrence.
 *
 * Two properties matter more than anything else here:
 *
 *  1. Idempotence. The cron fires every 15 minutes, a user can trigger a
 *     run by hand, and pm2 runs several API instances — so the same tick
 *     can genuinely happen twice at once. Raising a second ticket for an
 *     occurrence that already has one would turn a weekly greasing job
 *     into ninety-six tickets a day.
 *
 *  2. Not skipping occurrences. A schedule that was due three times while
 *     nobody was looking (a long weekend, a server that was down) must
 *     produce the occurrences it missed, not silently jump to next week.
 *     Maintenance that was never done is the thing the compliance number
 *     exists to show.
 *
 * The work is set-based: one INSERT ... SELECT per pass rather than a
 * query per schedule, so a company with 500 schedules is one round trip.
 */

const pool = require('../db');

/* Statuses that mean an occurrence is still being worked. A ticket in any
   of these blocks a duplicate for the same schedule and due date; a
   RESOLVED or CLOSED one does not, so the next occurrence can be raised. */
const LIVE_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS'];

/**
 * The Postgres interval for one step of each frequency.
 *
 * Kept as an explicit map rather than built from the enum name so the
 * quarterly and half-yearly steps are stated rather than inferred, and so
 * an unrecognised value fails loudly instead of producing a schedule that
 * silently never advances.
 */
const FREQUENCY_STEP = {
  DAILY:       '1 day',
  WEEKLY:      '1 week',
  MONTHLY:     '1 month',
  QUARTERLY:   '3 months',
  HALF_YEARLY: '6 months',
  YEARLY:      '1 year'
};

/**
 * How many occurrences a single schedule may catch up in one pass.
 *
 * A daily schedule whose next_due_at was left a year in the past would
 * otherwise raise 365 tickets in one tick and bury the queue. Catching up
 * a bounded number per pass means the backlog still clears — the next tick
 * takes the next batch — while no single run can flood the board.
 */
const MAX_CATCHUP_PER_PASS = 12;

/**
 * Raise the tickets that are due for one company and advance its
 * schedules.
 *
 * @param {number} companyId
 * @param {object} [opts]
 * @param {number} [opts.createdBy] user id recorded as the ticket author
 * @param {number} [opts.scheduleId] only this schedule — the one just saved
 * @returns {Promise<{created: number, advanced: number}>}
 */
exports.evaluateCompany = async (companyId, { createdBy = null, scheduleId = null } = {}) => {
  const client = await pool.connect();
  let created = 0;
  let advanced = 0;
  const raised = [];

  try {
    await client.query('BEGIN');

    /*
     * Take the schedules with work to do under a row lock for the duration
     * of the transaction. Two cluster instances ticking together would
     * otherwise both read the same rows, both insert, and both advance —
     * the unique index would reject the second insert, but the second
     * advance would still skip an occurrence. SKIP LOCKED lets the other
     * instance move on to different schedules instead of waiting.
     *
     * Work to do: an occurrence has come due, or the next occurrence has no
     * ticket being worked — none raised yet (a schedule just saved), or done
     * before its date (3 Dec 2026, the user: "I created three tickets but
     * they are not shown in Schedule Tickets" — a schedule's next ticket only
     * appeared on the day it fell due).
     */
    const { rows: due } = await client.query(
      `SELECT s.id, s.machine_id, s.title, s.description, s.frequency, s.next_due_at,
              s.assigned_user_id, s.grace_days, s.maintenance_type
         FROM maintenance_schedules s
        WHERE s.company_id = $1
          AND s.is_active = TRUE
          AND s.frequency IS NOT NULL
          AND s.next_due_at IS NOT NULL
          AND ($2::int IS NULL OR s.id = $2)
          AND (s.next_due_at <= NOW()
               OR NOT EXISTS (SELECT 1 FROM maintenance_tickets mt
                               WHERE mt.schedule_id = s.id AND mt.due_date = s.next_due_at
                                 AND mt.status = ANY($3)))
        ORDER BY s.next_due_at
        FOR UPDATE OF s SKIP LOCKED`,
      [companyId, scheduleId, LIVE_STATUSES]
    );

    for (const schedule of due) {
      const step = FREQUENCY_STEP[schedule.frequency];
      if (!step) {
        // Unrecognised frequency: leave the schedule alone rather than
        // guess a step and quietly put it on the wrong cycle.
        console.error(
          `[periodic] schedule ${schedule.id} has unknown frequency ${schedule.frequency}; skipped`
        );
        continue;
      }

      /*
       * Work forward from next_due_at in frequency steps: every occurrence
       * gets one ticket (never a second one, whatever became of the first),
       * occurrences that have come due are passed — so missed ones do not
       * vanish — and so is a future one already done. The walk stops at the
       * first future occurrence still to be done: its ticket is raised now,
       * so a schedule's next ticket is in Schedule Tickets, Upcoming
       * Maintenance and the tiles from the moment the schedule is saved.
       */
      let dueAt = new Date(schedule.next_due_at);
      let steps = 0;

      while (steps < MAX_CATCHUP_PER_PASS) {
        const { rowCount, rows } = await client.query(
          `INSERT INTO maintenance_tickets
             (company_id, machine_id, schedule_id, title, description,
              issue_type, priority, status, due_date, assigned_to, created_by)
           SELECT $1, $2, $3, $4, $5, 'PERIODIC', $6, $7, $8, $9, $10
            WHERE NOT EXISTS (
              SELECT 1 FROM maintenance_tickets mt
               WHERE mt.schedule_id = $3
                 AND mt.due_date    = $8
            ) RETURNING id, status`,
          [
            companyId,
            schedule.machine_id,
            schedule.id,
            schedule.title,
            schedule.description,
            priorityFor(schedule.frequency),
            schedule.assigned_user_id ? 'ASSIGNED' : 'OPEN',
            dueAt,
            schedule.assigned_user_id,
            createdBy
          ]
        );
        created += rowCount;
        raised.push(...rows);

        if (dueAt > new Date()) {
          // a future occurrence: stop at it unless it is already done
          const { rows: [occurrence] } = await client.query(
            `SELECT bool_or(status = ANY($3)) AS live FROM maintenance_tickets WHERE schedule_id = $1 AND due_date = $2`,
            [schedule.id, dueAt, LIVE_STATUSES]
          );
          if (occurrence?.live !== false) break;
        }
        dueAt = await addStep(client, dueAt, step);
        steps += 1;
      }

      await client.query(
        `UPDATE maintenance_schedules
            SET next_due_at = $2, last_generated_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
        [schedule.id, dueAt]
      );
      advanced += 1;
    }

    if (raised.length) {
      await client.query(
        `INSERT INTO ticket_status_history (ticket_id, from_status, to_status, note, changed_by)
         SELECT n.id, NULL, n.status, 'Raised automatically by the periodic maintenance engine', $3
           FROM unnest($1::bigint[], $2::ticket_status[]) AS n(id, status)`,
        [raised.map(t => t.id), raised.map(t => t.status), createdBy]
      );
    }
    await client.query('COMMIT');
    return { created, advanced };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

/**
 * Add one frequency step to a date, in the database rather than in JS.
 *
 * Postgres knows that one month after 31 January is 28 February and that a
 * day is not always 24 hours across a DST change. Doing this with
 * setMonth() would drift a monthly schedule onto the 3rd of March and keep
 * it there.
 */
async function addStep(client, from, step) {
  const { rows } = await client.query(
    `SELECT ($1::timestamptz + $2::interval) AS next`,
    [from, step]
  );

  /*
   * Coerce to a Date rather than trusting the driver to have done it.
   *
   * The catch-up loop compares this against `new Date()`. JavaScript's
   * relational comparison converts a Date to a NUMBER, so comparing it
   * against a timestamp *string* converts the string to NaN and every
   * comparison is false — the loop exits after one occurrence and the
   * missed ones vanish, with no error anywhere. node-postgres happens to
   * return a Date for timestamptz today, which means this would work
   * until a type parser somewhere changed it.
   */
  return new Date(rows[0].next);
}

/**
 * Longer-cycle work is the work nobody notices slipping, so it carries
 * more weight when it does come due. A daily greasing job missed once is
 * an inconvenience; a missed annual service is a machine running outside
 * its service interval.
 */
function priorityFor(frequency) {
  switch (frequency) {
    case 'YEARLY':
    case 'HALF_YEARLY': return 'HIGH';
    case 'QUARTERLY':
    case 'MONTHLY':     return 'MEDIUM';
    default:            return 'LOW';
  }
}

/**
 * Run every company that has at least one active recurring schedule.
 * One tenant's bad data must not stop maintenance for the others, so a
 * failure is recorded and the loop continues.
 */
exports.evaluateAll = async () => {
  const { rows: companies } = await pool.query(
    `SELECT DISTINCT company_id
       FROM maintenance_schedules
      WHERE is_active = TRUE AND frequency IS NOT NULL AND next_due_at IS NOT NULL`
  );

  let created = 0;
  let advanced = 0;
  const failed = [];

  for (const { company_id } of companies) {
    try {
      const res = await exports.evaluateCompany(company_id);
      created  += res.created;
      advanced += res.advanced;
    } catch (err) {
      failed.push({ company_id, error: err.message });
    }
  }

  return { companies: companies.length, created, advanced, failed };
};

exports.FREQUENCY_STEP = FREQUENCY_STEP;
exports.LIVE_STATUSES = LIVE_STATUSES;
exports.MAX_CATCHUP_PER_PASS = MAX_CATCHUP_PER_PASS;
exports.priorityFor = priorityFor;
