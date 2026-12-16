-- A run can be between reading the layout and comparing it at write time.
-- Even an empty layout must stop matching the old writer's array.
UPDATE questions
SET result_columns = jsonb_build_object(
  'version', 2,
  'pending', false,
  'generation', 0,
  'columns', result_columns #- '{0,retiredNames}',
  'retiredNames', CASE
    WHEN jsonb_array_length(result_columns #> '{0,retiredNames}') > 4096 THEN 'null'::jsonb
    ELSE coalesce(result_columns #> '{0,retiredNames}', '[]'::jsonb)
  END
)
WHERE jsonb_typeof(result_columns) = 'array';
