-- Quality reports have their own view and export permissions.
-- Carry forward access that matched both the role and the company.
BEGIN;
SET LOCAL lock_timeout = '5s';

INSERT INTO permissions (permission_key, description) VALUES
  ('page:quality-report:view', 'View Quality Report'),
  ('page:quality-report:export', 'Export Quality Report (CSV, Excel, PDF)')
ON CONFLICT (permission_key) DO NOTHING;

WITH existing AS (
  SELECT cp.company_id,
         BOOL_OR(p.permission_key IN ('page:quality:view', 'page:reports:view')) AS can_view,
         BOOL_OR(p.permission_key = 'page:reports:export') AS can_export
  FROM company_permissions cp
  JOIN permissions p ON p.id = cp.permission_id
  GROUP BY cp.company_id
)
INSERT INTO company_permissions (company_id, permission_id)
SELECT e.company_id, p.id
FROM existing e
JOIN permissions p ON p.permission_key = 'page:quality-report:view'
  OR (e.can_export AND p.permission_key = 'page:quality-report:export')
WHERE e.can_view
ON CONFLICT DO NOTHING;

WITH old_access AS (
  SELECT r.id AS role_id,
         BOOL_OR(p.permission_key IN ('page:quality:view', 'page:reports:view')) AS can_view,
         BOOL_OR(p.permission_key = 'page:reports:export') AS can_export
  FROM roles r
  JOIN role_permissions rp ON rp.role_id = r.id
  JOIN permissions p ON p.id = rp.permission_id
  WHERE r.company_id IS NOT NULL AND r.is_system = FALSE
    AND p.permission_key IN ('page:quality:view', 'page:reports:view', 'page:reports:export')
    AND (
      NOT EXISTS (SELECT 1 FROM company_permissions WHERE company_id = r.company_id)
      OR EXISTS (
        SELECT 1 FROM company_permissions
        WHERE company_id = r.company_id AND permission_id = p.id
      )
    )
  GROUP BY r.id
)
INSERT INTO role_permissions (role_id, permission_id)
SELECT a.role_id, p.id
FROM old_access a
JOIN permissions p ON p.permission_key = 'page:quality-report:view'
  OR (a.can_export AND p.permission_key = 'page:quality-report:export')
WHERE a.can_view
ON CONFLICT DO NOTHING;

COMMIT;
