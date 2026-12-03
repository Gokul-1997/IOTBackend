-- Undo 074. Refuses while any operator photo or company picture is catalogued:
-- those rows (and their files) would no longer satisfy 046's checks.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM media_assets WHERE purpose <> 'machine-images') THEN
    RAISE EXCEPTION 'Operator photos or company pictures are stored. Remove them before rolling back 074.';
  END IF;
END $$;

ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_storage_key_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_storage_key_check
  CHECK (storage_key = 'company-' || company_id || '/images/machines/' || filename);
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_purpose_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_purpose_check CHECK (purpose = 'machine-images');

ALTER TABLE operators DROP COLUMN IF EXISTS photo_url;

COMMIT;
