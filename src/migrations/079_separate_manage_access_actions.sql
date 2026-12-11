-- Carry forward existing access while making the controls independently editable.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TEMP TABLE mexa_access_split (
  new_key text PRIMARY KEY,
  description text NOT NULL,
  old_key text NOT NULL,
  old_view text
) ON COMMIT DROP;

INSERT INTO mexa_access_split VALUES
  ('page:analytics-preventive:rules', 'View alarm rules', 'page:analytics-preventive:view', NULL),
  ('page:analytics-preventive:edit', 'Add or edit alarm rules', 'page:maintenance:edit', 'page:analytics-preventive:view'),
  ('page:analytics-preventive:delete', 'Remove alarm rules', 'page:maintenance:delete', 'page:analytics-preventive:view'),
  ('page:analytics-preventive:generate', 'Generate breakdown tickets', 'page:maintenance:edit', 'page:analytics-preventive:view'),
  ('page:analytics-periodic:edit', 'Add or edit schedules', 'page:maintenance:edit', 'page:analytics-periodic:view'),
  ('page:analytics-periodic:delete', 'Stop schedules', 'page:maintenance:delete', 'page:analytics-periodic:view'),
  ('page:analytics-periodic:generate', 'Generate due tickets', 'page:maintenance:edit', 'page:analytics-periodic:view'),
  ('page:downtime:create-reason', 'Add reason codes', 'page:downtime:create', NULL),
  ('page:oee-hourly-report:view', 'View Hourly OEE Report', 'page:reports:view', NULL),
  ('page:oee-hourly-report:kpi', 'Hourly OEE Report summary cards', 'page:reports:kpi', 'page:reports:view'),
  ('page:oee-hourly-report:export', 'Export Hourly OEE Report', 'page:reports:export', 'page:reports:view'),
  ('page:shift-oee-report:view', 'View Shift OEE Report', 'page:reports:view', NULL),
  ('page:shift-oee-report:kpi', 'Shift OEE Report summary cards', 'page:reports:kpi', 'page:reports:view'),
  ('page:shift-oee-report:export', 'Export Shift OEE Report', 'page:reports:export', 'page:reports:view');

INSERT INTO permissions (permission_key, description)
SELECT new_key, description FROM mexa_access_split
ON CONFLICT (permission_key) DO NOTHING;

CREATE TEMP TABLE mexa_old_company_access ON COMMIT DROP AS
SELECT cp.company_id, ARRAY_AGG(p.permission_key) AS keys
FROM company_permissions cp
JOIN permissions p ON p.id = cp.permission_id
GROUP BY cp.company_id;

INSERT INTO company_permissions (company_id, permission_id)
SELECT co.company_id, p.id
FROM mexa_old_company_access co
JOIN mexa_access_split s ON s.old_key = ANY(co.keys)
  AND (s.old_view IS NULL OR s.old_view = ANY(co.keys))
JOIN permissions p ON p.permission_key = s.new_key
ON CONFLICT DO NOTHING;

WITH old_role_access AS (
  SELECT r.id AS role_id, ARRAY_AGG(p.permission_key) AS keys
  FROM roles r
  JOIN role_permissions rp ON rp.role_id = r.id
  JOIN permissions p ON p.id = rp.permission_id
  LEFT JOIN mexa_old_company_access co ON co.company_id = r.company_id
  WHERE r.company_id IS NOT NULL AND r.is_system = FALSE
    AND (co.keys IS NULL OR p.permission_key = ANY(co.keys))
  GROUP BY r.id
)
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.role_id, p.id
FROM old_role_access r
JOIN mexa_access_split s ON s.old_key = ANY(r.keys)
  AND (s.old_view IS NULL OR s.old_view = ANY(r.keys))
JOIN permissions p ON p.permission_key = s.new_key
ON CONFLICT DO NOTHING;

COMMIT;
