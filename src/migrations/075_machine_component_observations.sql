BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE components ADD COLUMN IF NOT EXISTS machine_imported BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE machine_component_state (
  machine_id INT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
  company_id INT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  plant_id INT,
  device_time BIGINT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  details JSONB,
  component_id INT REFERENCES components(id) ON DELETE SET NULL
);

-- The collector can record observations through this function. It needs no
-- direct rights to change the catalogue or software-managed jobs.
CREATE FUNCTION record_machine_components(batch JSONB) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  reading RECORD;
  previous machine_component_state%ROWTYPE;
  observed_part_name TEXT;
  observed_part_number TEXT;
  operation TEXT;
  cycle_seconds INT;
  target_qty INT;
  factor INT;
  matches INT[];
  component INT;
BEGIN
  FOR reading IN
    SELECT (item->>'machine_id')::INT AS machine_id, (item->>'company_id')::INT AS company_id,
           (item->>'plant_id')::INT AS plant_id, (item->>'device_time')::BIGINT AS device_time,
           (item->>'received_at')::TIMESTAMPTZ AS received_at, NULLIF(item->'details','null'::JSONB) AS details
      FROM jsonb_array_elements(batch) WITH ORDINALITY AS records(item, ordinal)
      ORDER BY machine_id, device_time, received_at, ordinal
  LOOP
    -- Match the machine's current placement, even if the collector's cache was stale.
    -- This is also the lock used by manual component creation and job changes.
    PERFORM 1 FROM machines m WHERE m.id = reading.machine_id AND m.company_id = reading.company_id
      AND m.plant_id IS NOT DISTINCT FROM reading.plant_id AND m.is_active FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;

    SELECT * INTO previous FROM machine_component_state s WHERE s.machine_id = reading.machine_id;
    IF FOUND AND previous.company_id = reading.company_id AND previous.plant_id IS NOT DISTINCT FROM reading.plant_id
       AND (reading.device_time, reading.received_at) <= (previous.device_time, previous.received_at)
    THEN CONTINUE; END IF;

    observed_part_name := NULLIF(btrim(reading.details->>'part_name'), '');
    observed_part_number := NULLIF(btrim(reading.details->>'part_number'), '');
    operation := NULLIF(btrim(reading.details->>'operation_number'), '');
    cycle_seconds := (reading.details->>'cycle_time_seconds')::INT;
    target_qty := (reading.details->>'target')::INT;
    factor := (reading.details->>'multiplication_factor')::INT;
    component := NULL;

    IF observed_part_name IS NOT NULL AND observed_part_number IS NOT NULL THEN
      SELECT array_agg(candidate.id) INTO matches FROM (
        SELECT c.id FROM components c
        WHERE c.machine_id = reading.machine_id AND c.company_id = reading.company_id
          AND lower(btrim(c.part_number)) = lower(observed_part_number)
          AND (operation IS NULL OR lower(btrim(c.operation_number)) = lower(operation))
        ORDER BY c.id LIMIT 2
      ) candidate;
      IF cardinality(matches) = 1 THEN
        component := matches[1];
        -- Only fill missing settings on imported rows. Preserve curated values.
        UPDATE components c SET cycle_time = COALESCE(c.cycle_time, make_interval(secs => cycle_seconds)),
          cycle_time_seconds = CASE WHEN c.cycle_time IS NULL AND cycle_seconds IS NOT NULL
                                    THEN cycle_seconds ELSE c.cycle_time_seconds END,
          target = COALESCE(c.target, target_qty), multiplication_factor = COALESCE(c.multiplication_factor, factor)
        WHERE c.id = component AND c.machine_imported AND (
          (c.cycle_time IS NULL AND cycle_seconds IS NOT NULL)
          OR (c.target IS NULL AND target_qty IS NOT NULL)
          OR (c.multiplication_factor IS NULL AND factor IS NOT NULL));
      ELSIF matches IS NULL THEN
        -- Keep the controller observation if an installation has a narrower
        -- catalogue column. A label must never quarantine its telemetry reading.
        BEGIN
          INSERT INTO components (plant_id, company_id, machine_id, part_name, part_number, operation_number,
                                  cycle_time, cycle_time_seconds, target, multiplication_factor, machine_imported)
          VALUES (reading.plant_id, reading.company_id, reading.machine_id, observed_part_name, observed_part_number, operation,
                  make_interval(secs => cycle_seconds), COALESCE(cycle_seconds, 0), target_qty, factor, TRUE)
          RETURNING id INTO component;
        EXCEPTION WHEN string_data_right_truncation THEN
          RAISE WARNING 'Component text exceeds a catalogue field limit for machine %', reading.machine_id;
        END;
      END IF;
    END IF;

    INSERT INTO machine_component_state (machine_id, company_id, plant_id, device_time, received_at, details, component_id)
    VALUES (reading.machine_id, reading.company_id, reading.plant_id, reading.device_time, reading.received_at,
            reading.details, component)
    ON CONFLICT (machine_id) DO UPDATE SET company_id = EXCLUDED.company_id, plant_id = EXCLUDED.plant_id,
      device_time = EXCLUDED.device_time, received_at = EXCLUDED.received_at, details = EXCLUDED.details,
      component_id = EXCLUDED.component_id;
  END LOOP;
END;
$$;

DO $$ BEGIN
  EXECUTE format('ALTER FUNCTION record_machine_components(JSONB) SET search_path = pg_catalog, %I, pg_temp', current_schema());
END $$;
REVOKE ALL ON FUNCTION record_machine_components(JSONB) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'machine_api_user') THEN
    GRANT EXECUTE ON FUNCTION record_machine_components(JSONB) TO machine_api_user;
  END IF;
END $$;
COMMIT;
