-- Undo 076. The rejected and rework quantities stay; only which component
-- each line was for is lost. Roll the API back to before 076 first: it
-- reads and writes these columns.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE quality_entries
  DROP COLUMN IF EXISTS component_name,
  DROP COLUMN IF EXISTS component_id;

COMMIT;
