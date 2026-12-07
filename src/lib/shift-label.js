/*
 * How a shift is named on screen, in exports and in emailed reports: by its
 * name ("Morning Shift"), never by its code ("SHIFT-A") — the user, 7 Dec
 * 2026: "all pages, don't show the shift code, only the shift name". The
 * code stays the shift's key on the Shifts page and in filters; a shift
 * saved before names were required, with none, falls back to its code so it
 * is never blank.
 */

/** The label for a shift row ({ shift_name, shift_code }), or null. */
function shiftLabel(shift) {
  const name = typeof shift?.shift_name === 'string' ? shift.shift_name.trim() : '';
  if (name) return name;
  const code = typeof shift?.shift_code === 'string' ? shift.shift_code.trim() : '';
  return code || null;
}

/** The same rule in SQL, for a shifts table aliased `alias`. */
const shiftLabelSql = (alias = 's') =>
  `COALESCE(NULLIF(BTRIM(${alias}.shift_name), ''), ${alias}.shift_code)`;

/**
 * The same, inside a query grouped by the shift's name and id: the code is
 * read through MAX — one shift id has one code — so the GROUP BY stays as it is.
 */
const shiftLabelGroupedSql = (alias = 's') =>
  `COALESCE(NULLIF(BTRIM(${alias}.shift_name), ''), MAX(${alias}.shift_code))`;

module.exports = { shiftLabel, shiftLabelSql, shiftLabelGroupedSql };
