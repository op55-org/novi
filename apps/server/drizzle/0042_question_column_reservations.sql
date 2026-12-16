-- A server writing the array-only form of questions.result_columns could
-- erase reserved output names. Fence its writes even though the column
-- remains JSONB. The document is read at its stored version.
SELECT 1;
