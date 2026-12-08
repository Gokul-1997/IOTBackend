-- Undo 077: removes the Machine Hour Rates permissions and every grant of
-- them (company_permissions and role_permissions cascade). The rates
-- themselves (machines.hour_rate) are not touched. Roll the API and the
-- frontend back first: they check these keys, and an API from 077 on would
-- start them again from APP_MODULES at its next start.
BEGIN;
SET LOCAL lock_timeout = '5s';

DELETE FROM permissions WHERE permission_key IN ('page:hour-rates:view', 'page:hour-rates:edit');

COMMIT;
