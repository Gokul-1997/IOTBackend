-- 074 — Operator photos and the company's own picture (3 Dec 2026, the user:
-- "operator photo needs to be in the software", "profile picture of the
-- customer company").
--
-- Both are kept as machine photos are (046): the file on the API's own disk
-- under the company's folder, its owner, type, size and checksum in
-- media_assets, read only through the authorised file route. 046 allowed one
-- purpose and one folder; this allows three:
--
--   machine-images    company-<id>/images/machines/<uuid>.<ext>
--   operator-photos   company-<id>/images/operators/<uuid>.<ext>
--   company-logos     company-<id>/images/company/<uuid>.<ext>
--
-- operators.photo_url holds the photo's canonical reference, as
-- machines.image_url does; companies.logo_url already exists.
-- Additive: no row is changed. Rollback: rollback/074_operator_photos_company_picture_down.sql.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE operators ADD COLUMN IF NOT EXISTS photo_url TEXT;
COMMENT ON COLUMN operators.photo_url IS
  'The operator''s photo: /api/files/companies/<id>/images/operators/<file>, an image of media_assets (purpose operator-photos).';

ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_purpose_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_purpose_check
  CHECK (purpose IN ('machine-images', 'operator-photos', 'company-logos'));

ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_storage_key_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_storage_key_check
  CHECK (storage_key = 'company-' || company_id || '/images/'
         || CASE purpose WHEN 'operator-photos' THEN 'operators' WHEN 'company-logos' THEN 'company' ELSE 'machines' END
         || '/' || filename);

COMMIT;
