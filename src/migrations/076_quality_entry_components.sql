-- Which component a rejected or rework line is for (8 Dec 2026, the user:
-- "in case 2 components run that time"). One machine can run several jobs in
-- a shift (machine_current_job), so each reason line on the Quality page now
-- names the component its parts came from.
--
-- component_id  the component chosen for the line; ON DELETE SET NULL, so
--               removing a component never removes quality records.
-- component_name the component's name when the line was saved, so a line whose
--               component was deleted later still says what it was for.
--
-- Both are NULL on every existing line ("not specified"), and on lines saved
-- by a client that does not send a component. Every report and OEE rollup
-- sums reject_qty / rework_qty and is unchanged.
--
-- quality_entries holds a few dozen rows: adding two nullable columns is a
-- metadata change, and the foreign key validates instantly (all NULL).

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE quality_entries
  ADD COLUMN IF NOT EXISTS component_id INT REFERENCES components(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS component_name VARCHAR(255);

COMMENT ON COLUMN quality_entries.component_id IS
  'The component this rejected or rework line is for (NULL: not specified).';
COMMENT ON COLUMN quality_entries.component_name IS
  'The component''s name when the line was saved, kept if the component is later deleted.';

COMMIT;
