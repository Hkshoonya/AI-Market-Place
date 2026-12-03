\set ON_ERROR_STOP on

-- Run only in a disposable database.
CREATE TABLE public.models (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  license text,
  license_name text,
  is_open_weights boolean
);

INSERT INTO public.models (slug, license, license_name, is_open_weights)
SELECT 'civitai-' || n || '-checkpoint', 'open_source', 'civitai', true
FROM generate_series(1, 205) AS n;

INSERT INTO public.models (slug, license, license_name, is_open_weights) VALUES
  ('civitai-300-curated', 'open_source', 'Apache-2.0', true),
  ('civitai-301-manual', 'commercial', 'civitai', true),
  ('civitai-302-unverified', 'open_source', 'civitai', NULL),
  ('not-civitai-legacy', 'open_source', 'civitai', true);

\ir ../maintenance/repair-civitai-legacy-labels.sql
DO $$
BEGIN
  IF (SELECT count(*) FROM public.models WHERE license = 'custom' AND is_open_weights IS NULL) <> 200 THEN
    RAISE EXCEPTION 'Expected exactly one bounded batch of 200 repairs';
  END IF;
END;
$$;

\ir ../maintenance/repair-civitai-legacy-labels.sql
\ir ../maintenance/repair-civitai-legacy-labels.sql
DO $$
BEGIN
  IF (SELECT count(*) FROM public.models WHERE license = 'custom'
      AND license_name = 'Model-specific Civitai terms' AND is_open_weights IS NULL) <> 205 THEN
    RAISE EXCEPTION 'Expected 205 repaired legacy rows after retries';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.models WHERE slug = 'civitai-300-curated' AND license_name = 'Apache-2.0' AND is_open_weights)
     OR NOT EXISTS (SELECT 1 FROM public.models WHERE slug = 'civitai-301-manual' AND license = 'commercial' AND is_open_weights)
     OR NOT EXISTS (SELECT 1 FROM public.models WHERE slug = 'civitai-302-unverified' AND license = 'open_source' AND is_open_weights IS NULL)
     OR NOT EXISTS (SELECT 1 FROM public.models WHERE slug = 'not-civitai-legacy' AND license = 'open_source' AND is_open_weights) THEN
    RAISE EXCEPTION 'Repair must preserve curated or unrelated classifications';
  END IF;
END;
$$;
