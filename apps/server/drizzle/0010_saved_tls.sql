-- PostgreSQL and MySQL sources saved without an encryption choice were read
-- as "Encrypted, certificate not checked"; every engine now starts at
-- verified. Writing the choice they had keeps them as they were saved.
UPDATE "data_sources"
SET "settings" = "settings" || '{"tls": "require"}'::jsonb
WHERE "engine" IN ('postgres', 'mysql') AND NOT ("settings" ? 'tls');
