-- Machine Hour Rates becomes a page and a permission of its own (8 Dec 2026,
-- the user: "Energy and Machine hour rate separate pages; super admin shows or
-- hides each for a company; taking one away must not affect the other").
--
-- Until now the rates were edited on the Energy "Tariff & Rates" page (opened
-- by page:analytics-energy:settings) and on each machine's form
-- (page:machines:edit). page:hour-rates:view / :edit now govern both, apart
-- from Energy: a company without Energy still sets its rates.
--
-- WHAT THIS PRESERVES: nobody loses a way to see or set rates they have today.
--   companies: those granted the Tariff page or Machines → Edit get both new
--              keys (a company with no grants at all is unrestricted already);
--   roles:     roles holding Machines → Edit get both; roles holding only the
--              Tariff page, who could see the rates there, get View.
-- S&T narrows it per company afterwards in Manage Access, where it is listed
-- under Master as "Machine Hour Rates".
--
-- ORDER: apply this, then deploy the API, then the frontend. Company admins
-- follow the company grant, read live; other roles carry their permissions
-- in the sign-in token, refreshed within about 15 minutes.
--
-- Idempotent: ON CONFLICT DO NOTHING throughout, and the permission rows are
-- the ones seedPermissions() makes from APP_MODULES.

BEGIN;
SET LOCAL lock_timeout = '5s';

INSERT INTO permissions (permission_key, description) VALUES
  ('page:hour-rates:view', 'View Page — Machine Hour Rates'),
  ('page:hour-rates:edit', 'Edit rates — Machine Hour Rates')
ON CONFLICT (permission_key) DO NOTHING;

-- Companies that could open the Tariff page or edit machines keep their rates.
INSERT INTO company_permissions (company_id, permission_id)
SELECT DISTINCT cp.company_id, np.id
  FROM company_permissions cp
  JOIN permissions op ON op.id = cp.permission_id
                     AND op.permission_key IN ('page:analytics-energy:settings', 'page:machines:edit')
  CROSS JOIN permissions np
 WHERE np.permission_key IN ('page:hour-rates:view', 'page:hour-rates:edit')
ON CONFLICT DO NOTHING;

-- Roles that could change a machine's rate on its form: view and edit.
INSERT INTO role_permissions (role_id, permission_id)
SELECT DISTINCT rp.role_id, np.id
  FROM role_permissions rp
  JOIN permissions op ON op.id = rp.permission_id AND op.permission_key = 'page:machines:edit'
  CROSS JOIN permissions np
 WHERE np.permission_key IN ('page:hour-rates:view', 'page:hour-rates:edit')
ON CONFLICT DO NOTHING;

-- Roles that could open the Tariff page, where the rates were listed: view.
INSERT INTO role_permissions (role_id, permission_id)
SELECT DISTINCT rp.role_id, np.id
  FROM role_permissions rp
  JOIN permissions op ON op.id = rp.permission_id AND op.permission_key = 'page:analytics-energy:settings'
  CROSS JOIN permissions np
 WHERE np.permission_key = 'page:hour-rates:view'
ON CONFLICT DO NOTHING;

COMMIT;
