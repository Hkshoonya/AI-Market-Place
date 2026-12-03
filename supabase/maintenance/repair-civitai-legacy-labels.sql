-- Apply only after the old Civitai importer has been replaced.
-- Each run repairs at most 200 rows carrying all three of its legacy labels.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

WITH candidates AS (
  SELECT id
  FROM public.models
  WHERE slug ~ '^civitai-[0-9]+-'
    AND license = 'open_source'
    AND license_name = 'civitai'
    AND is_open_weights IS TRUE
  ORDER BY id
  LIMIT 200
  FOR UPDATE SKIP LOCKED
), repaired AS (
  UPDATE public.models AS model
  SET license = 'custom',
      license_name = 'Model-specific Civitai terms',
      is_open_weights = NULL
  FROM candidates
  WHERE model.id = candidates.id
  RETURNING model.id
)
SELECT count(*) AS repaired_this_batch FROM repaired;

COMMIT;
