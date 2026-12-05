-- The built-in groups and the root collection, with the fixed ids in @novi/core.
INSERT INTO "groups" ("id", "name", "description", "created_at", "updated_at") VALUES
  ('00000000-0000-7000-8000-000000000001', 'Everyone', 'Every person who can sign in.', now(), now()),
  ('00000000-0000-7000-8000-000000000002', 'Administrators', 'People who can do everything, including managing people, data sources, and permissions.', now(), now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "collections" ("id", "parent_id", "owner_id", "name", "description", "created_at", "updated_at") VALUES
  ('00000000-0000-7000-8000-000000000010', NULL, NULL, 'Our analytics', NULL, now(), now())
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
-- Everyone may see what is shared until an administrator grants more; people save their own work in their personal collections.
INSERT INTO "content_grants" ("group_id", "collection_id", "level") VALUES
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', 'view')
ON CONFLICT DO NOTHING;
