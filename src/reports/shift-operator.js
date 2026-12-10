/**
 * The operator assigned to a machine and shift on the record's date.
 * Reassignment keeps older rows but may leave their end dates unset. A newer
 * assignment supersedes those rows from its start. Machine assignments
 * created together can cover several machines. Leave multiple operators
 * unassigned because the record does not identify who ran it.
 */
function shiftOperatorJoin(machine, shift, day) {
  return `LEFT JOIN LATERAL (
    SELECT MIN(o.id) AS operator_id, MIN(o.operator_name) AS operator_name
    FROM operators o
    JOIN LATERAL (
      SELECT a.shift_id, a.effective_to
      FROM operator_shift_assignments a
      WHERE a.operator_id = o.id AND a.company_id = $1 AND a.effective_from <= ${day}
      ORDER BY a.effective_from DESC, a.id DESC LIMIT 1
    ) shift_assignment ON shift_assignment.shift_id = ${shift}
      AND (shift_assignment.effective_to IS NULL OR shift_assignment.effective_to >= ${day})
    WHERE o.company_id = $1
      AND EXISTS (
        SELECT 1 FROM (
          SELECT a.machine_id, a.assigned_to,
                 DENSE_RANK() OVER (ORDER BY a.assigned_from DESC, a.is_active DESC NULLS LAST) AS batch_rank
          FROM operator_machine_assignments a
          WHERE a.company_id = $1 AND a.operator_id = o.id AND a.assigned_from <= ${day}
        ) machine_assignment
        WHERE batch_rank = 1 AND machine_id = ${machine}
          AND (assigned_to IS NULL OR assigned_to >= ${day})
      )
    HAVING COUNT(*) = 1
  ) op ON TRUE`;
}

module.exports = { shiftOperatorJoin };
