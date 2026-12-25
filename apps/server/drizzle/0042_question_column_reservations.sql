-- A run can be between reading the layout and comparing it at write time.
-- Even an empty layout must stop matching the old writer's array, and so
-- must the names alone that it kept for SQL awaiting its first run.
UPDATE questions
SET result_columns = CASE jsonb_typeof(result_columns)
  WHEN 'array' THEN jsonb_build_object(
    'version', 2,
    'pending', false,
    'generation', 0,
    'columns', result_columns #- '{0,retiredNames}',
    'retiredNames', CASE
      WHEN jsonb_array_length(result_columns #> '{0,retiredNames}') > 4096 THEN 'null'::jsonb
      ELSE coalesce(result_columns #> '{0,retiredNames}', '[]'::jsonb)
    END
  )
  ELSE jsonb_build_object(
    'version', 2,
    'pending', true,
    'generation', 0,
    'columns', '[]'::jsonb,
    'retiredNames', CASE
      WHEN jsonb_array_length(result_columns -> 'retiredNames') > 4096 THEN 'null'::jsonb
      ELSE result_columns -> 'retiredNames'
    END
  )
END
WHERE jsonb_typeof(result_columns) = 'array'
   OR result_columns @> '{"version": 1}'::jsonb;
