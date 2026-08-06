DO $$
DECLARE
  invalid_total bigint;
  invalid_entries text;
BEGIN
  LOCK TABLE metric_definitions, derived_metric_definitions IN ACCESS EXCLUSIVE MODE;

  WITH invalid_names AS (
    SELECT 'metric'::text AS kind, id, name
    FROM metric_definitions
    WHERE NOT (
      name = btrim(name)
      AND length(name) BETWEEN 1 AND 63
      AND name COLLATE "C" ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'
    )
    UNION ALL
    SELECT 'equation'::text AS kind, id, name
    FROM derived_metric_definitions
    WHERE NOT (
      name = btrim(name)
      AND length(name) BETWEEN 1 AND 63
      AND name COLLATE "C" ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'
    )
  ),
  first_twenty AS (
    SELECT kind, id, name
    FROM invalid_names
    ORDER BY kind, id
    LIMIT 20
  )
  SELECT
    (SELECT count(*) FROM invalid_names),
    COALESCE(
      (
        SELECT string_agg(
          format(
            '%s:%s:%s',
            kind,
            id,
            quote_literal(regexp_replace(left(name, 80), '[[:cntrl:]]', '?', 'g'))
          ),
          ', ' ORDER BY kind, id
        )
        FROM first_twenty
      ),
      'none'
    )
  INTO invalid_total, invalid_entries;

  IF invalid_total > 0 THEN
    RAISE EXCEPTION 'metric name policy migration blocked by invalid names'
      USING
        DETAIL = format(
          'invalid metric/equation names: %s; first 20: %s',
          invalid_total,
          invalid_entries
        ),
        HINT = 'Rename invalid definitions to lowercase snake_case, then rerun the migration';
  END IF;

  ALTER TABLE derived_metric_definitions
    DROP CONSTRAINT derived_metric_definitions_name_present_check;
  ALTER TABLE derived_metric_definitions
    ADD CONSTRAINT derived_metric_definitions_name_format_check
    CHECK (
      name = btrim(name)
      AND length(name) BETWEEN 1 AND 63
      AND name COLLATE "C" ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'
    );
  ALTER TABLE metric_definitions
    ADD CONSTRAINT metric_definitions_name_format_check
    CHECK (
      name = btrim(name)
      AND length(name) BETWEEN 1 AND 63
      AND name COLLATE "C" ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'
    );
END
$$;