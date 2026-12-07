const db = require('../db');
const { ownedOrThrow } = require('../lib/tenant');
const { tableQuery, listValues, BLANK } = require('../lib/table-query');
const { machineOrder } = require('../lib/machine-order');
const { shiftLabelSql } = require('../lib/shift-label');
const media = require('../files/media.service');

/* The operator's photo (3 Dec 2026, the user: "operator photo needs to be in
   the software"): uploaded first (POST /api/upload/operators), its reference
   saved here — this company's own operator photo, or none. */
const photoOf = (company_id, value, existingUrl) =>
  media.validatePictureReference({ user: { company_id }, imageUrl: value, kind: 'operators', existingUrl });
const { validateCreate, normalizeOptionalDetails } = require('../helpers/validators/operator.validator');

exports.create = async (data, plant_id, company_id) => {
  validateCreate(data);
  data = normalizeOptionalDetails(data);
  // the shift and machines come from the request: they must be this company's
  await ownedOrThrow(company_id, { shift_id: data.shift_id, machine_ids: data.machine_ids });
  const photo = await photoOf(company_id, data.photo_url);

  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO operators
       (plant_id, company_id, operator_code, operator_name, skill_level, photo_url, phone_number, date_of_birth)
       VALUES (NULL,$1,$2,$3,$4,$5,$6,$7)
       RETURNING id`,
      [company_id, data.operator_code, data.operator_name, data.skill_level, photo, data.phone_number ?? null, data.date_of_birth ?? null]
    );

    const operatorId = rows[0].id;

    await client.query(
      `INSERT INTO operator_shift_assignments
       (company_id, operator_id, shift_id, effective_from)
       VALUES ($1,$2,$3,CURRENT_DATE)`,
      [company_id, operatorId, data.shift_id]
    );

    for (const m of data.machine_ids || []) {
      await client.query(
        `INSERT INTO operator_machine_assignments
         (company_id, operator_id, machine_id, assigned_from)
         VALUES ($1,$2,$3,CURRENT_DATE)`,
        [company_id, operatorId, m]
      );
    }

    await client.query('COMMIT');

    return {
      status: 'success',
      message: 'Operator created successfully',
      data: { operator_id: operatorId }
    };

  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
};


/* The machines each operator is on (2 Dec 2026, the user: "a new column for
   the current machine he was assigned"): the active assignments, those
   already started first, in machine-name order; one starting on a later day
   (the Assignment page takes a date) carries that day. "Today" is the
   company's own day. This company's machines only. */
const ON_MACHINE = machineOrder('m.machine_serial_no');
const CURRENT_MACHINES = `
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id', m.id, 'name', m.machine_serial_no, 'from', a.assigned_from::text,
                                          'upcoming', a.assigned_from > t.today)
                       ORDER BY a.assigned_from > t.today, ${ON_MACHINE}, m.id) AS machines,
             (array_agg(m.machine_serial_no ORDER BY a.assigned_from > t.today, ${ON_MACHINE}, m.id))[1] AS first_machine
        FROM operator_machine_assignments a
        JOIN machines m ON m.id = a.machine_id AND m.company_id = o.company_id
        CROSS JOIN (SELECT (NOW() AT TIME ZONE c.timezone)::date AS today FROM companies c WHERE c.id = o.company_id) t
       WHERE a.operator_id = o.id AND a.is_active = TRUE
    ) am ON TRUE`;
const ASSIGNED = `SELECT 1 FROM operator_machine_assignments fa
                    JOIN machines fm ON fm.id = fa.machine_id AND fm.company_id = o.company_id
                   WHERE fa.operator_id = o.id AND fa.is_active = TRUE`;
const MACHINE_ID = /^[1-9][0-9]{0,8}$/;
// the operator's shift as every screen names it: its name, else its code (7 Dec 2026)
const SHIFT = shiftLabelSql('s');

exports.list = async (plant_id, query, company_id) => {
  const page = Math.max(1, parseInt(query.page) || 1);
  const limit = Math.min(1000, Math.max(1, parseInt(query.limit) || 10));
  const offset = (page - 1) * limit;
  const search = query.search || '';
  /* Named columns only: this goes into the SQL text, and was taken from the
     query string as it came. */
  const SORTABLE = {
    created_at: 'o.created_at', operator_code: 'o.operator_code', operator_name: 'o.operator_name',
    skill_level: 'o.skill_level', is_active: 'o.is_active', shift_name: SHIFT, machine_count: 'machine_count'
  };
  const sortBy = SORTABLE[String(query.sortBy || '').replace(/^o\./, '')] || 'o.created_at';
  const order = query.order === 'asc' ? 'ASC' : 'DESC';

  const values = [company_id];
  let where = `WHERE o.company_id = $1`;
  /* The Operators table's header (lib/table-query.js, 29 Oct 2026): sort any
     column; filter the shift and status; search the code and the name. */
  const table = tableQuery(query, {
    sort: {
      code: 'o.operator_code', name: 'o.operator_name', shift: SHIFT, machines: 'COUNT(om.machine_id)', status: 'o.is_active',
      // the current machine, by name; operators on none last either way
      machine: dir => `(am.first_machine IS NULL), ${machineOrder('am.first_machine', dir)}`
    },
    filter: { shift: SHIFT, status: 'o.is_active' },
    search: { code: 'o.operator_code', name: 'o.operator_name', shift: SHIFT }
  }, values);
  for (const w of table.where) where += ` AND ${w}`;

  /* ?f_machine=7,9 — operators on any of these machines; __blank__ — on none.
     Machine ids, so two machines with one name stay apart. */
  const machines = listValues(query.f_machine, 'machine');
  if (machines) {
    const ids = machines.filter(v => v !== BLANK);
    if (ids.some(v => !MACHINE_ID.test(v))) throw { status: 400, message: 'A machine to filter by is not a machine id' };
    const parts = [];
    if (ids.length) {
      values.push(ids.map(Number));
      parts.push(`EXISTS (${ASSIGNED} AND fa.machine_id = ANY($${values.length}::int[]))`);
    }
    if (machines.includes(BLANK)) parts.push(`NOT EXISTS (${ASSIGNED})`);
    where += ` AND ${parts.length > 1 ? `(${parts.join(' OR ')})` : parts[0]}`;
  }

  if (search) {
    values.push(`%${search}%`);
    where += `
      AND (
        o.operator_code ILIKE $${values.length}
        OR o.operator_name ILIKE $${values.length}
        OR ${SHIFT} ILIKE $${values.length}
      )
    `;
  }

  const totalQuery = `
    SELECT COUNT(DISTINCT o.id) AS total
    FROM operators o
    LEFT JOIN operator_shift_assignments os
      ON os.operator_id=o.id AND os.is_active=TRUE
    LEFT JOIN shifts s ON s.id=os.shift_id
    ${where}
  `;

  const listQuery = `
    SELECT
      o.id,
      o.operator_code,
      o.operator_name,
      o.skill_level,
      o.is_active,
      o.photo_url,

      ${SHIFT} AS shift_name,
      s.start_time,
      s.end_time,

      COUNT(om.machine_id) AS machine_count,
      COALESCE(am.machines, '[]'::jsonb) AS current_machines

    FROM operators o
    LEFT JOIN operator_shift_assignments os
      ON os.operator_id=o.id AND os.is_active=TRUE
    LEFT JOIN shifts s ON s.id=os.shift_id
    LEFT JOIN operator_machine_assignments om
      ON om.operator_id=o.id AND om.is_active=TRUE
    ${CURRENT_MACHINES}

    ${where}
    GROUP BY o.id, s.shift_name, s.shift_code, s.start_time, s.end_time, am.machines, am.first_machine
    ORDER BY ${table.orderBy ? `${table.orderBy}, o.id` : `${sortBy} ${order}`}
    LIMIT ${limit} OFFSET ${offset}
  `;

  const totalRes = await db.query(totalQuery, values);
  const dataRes = await db.query(listQuery, values);

  const total = parseInt(totalRes.rows[0].total);

  return {
    status: 'success',
    data: dataRes.rows,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    }
  };
};

// operator.service.js

exports.update = async (id, data, plant_id, company_id) => {
  data = normalizeOptionalDetails(data);
  /* The field update below is scoped to the company, but the assignment
     changes after it were keyed on the operator id alone: another company's
     operator could be moved to other machines and shifts. */
  await ownedOrThrow(company_id, { operator_id: id, shift_id: data.shift_id, machine_ids: data.machine_ids });
  if (data.photo_url !== undefined) {
    const { rows: [current] } = await db.query('SELECT photo_url FROM operators WHERE id = $1 AND company_id = $2', [id, company_id]);
    data = { ...data, photo_url: await photoOf(company_id, data.photo_url, current?.photo_url) };
  }

  const client = await db.connect();

  try {
    await client.query('BEGIN');

    // 🔹 Update basic operator fields (dynamic)
    const fields = [];
    const values = [];
    let index = 1;

    const allowedFields = [
      'operator_code',
      'operator_name',
      'skill_level',
      'phone_number',
      'date_of_birth',
      'photo_url',
      'is_active'
    ];

    allowedFields.forEach(field => {
      if (data[field] !== undefined) {
        fields.push(`${field} = $${index}`);
        values.push(data[field]);
        index++;
      }
    });

    if (fields.length > 0) {
      values.push(id);
      values.push(company_id);

      await client.query(
        `
        UPDATE operators
        SET ${fields.join(', ')}
        WHERE id = $${index} AND company_id = $${index + 1}
        `,
        values
      );
    }

    // 🔹 Update shift assignment
    if (data.shift_id) {
      await client.query(
        `
        UPDATE operator_shift_assignments
        SET is_active = FALSE
        WHERE operator_id = $1
        `,
        [id]
      );

      await client.query(
        `
        INSERT INTO operator_shift_assignments
        (company_id, operator_id, shift_id, effective_from)
        VALUES ($1,$2,$3,CURRENT_DATE)
        `,
        [company_id, id, data.shift_id]
      );
    }

    // 🔹 Update machine assignments
    if (data.machine_ids) {
      await client.query(
        `
        UPDATE operator_machine_assignments
        SET is_active = FALSE
        WHERE operator_id = $1
        `,
        [id]
      );

      for (const m of data.machine_ids) {
        await client.query(
          `
          INSERT INTO operator_machine_assignments
          (company_id, operator_id, machine_id, assigned_from)
          VALUES ($1,$2,$3,CURRENT_DATE)
          `,
          [company_id, id, m]
        );
      }
    }

    await client.query('COMMIT');

    return {
      status: 'success',
      message: 'Operator updated successfully'
    };

  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
};

exports.getById = async (id, plant_id, company_id) => {

  // Basic operator
  const operator = await db.query(
    `SELECT id, operator_code, operator_name, skill_level, is_active, photo_url,
            phone_number, date_of_birth::text AS date_of_birth
     FROM operators
     WHERE id = $1 AND company_id = $2`,
    [id, company_id]
  );

  if (operator.rowCount === 0) {
    throw new Error('Operator not found');
  }

  // Active shift
  const shift = await db.query(
    `SELECT shift_id
     FROM operator_shift_assignments
     WHERE operator_id = $1
       AND is_active = TRUE
     LIMIT 1`,
    [id]
  );

  // Active machines
  const machines = await db.query(
    `SELECT machine_id
     FROM operator_machine_assignments
     WHERE operator_id = $1
       AND is_active = TRUE`,
    [id]
  );

  return {
    status: 'success',
    data: {
      ...operator.rows[0],
      shift_id: shift.rows[0]?.shift_id || null,
      machine_ids: machines.rows.map(m => m.machine_id)
    }
  };
};
exports.remove = async (id, plant_id, company_id) => {
  const result = await db.query(
    `DELETE FROM operators WHERE id = $1 AND company_id = $2 RETURNING id`,
    [id, company_id]
  );

  if (result.rowCount === 0) {
    const err = new Error('Operator not found');
    err.status = 404;
    throw err;
  }

  return { status: 'success', message: 'Operator deleted successfully' };
};
