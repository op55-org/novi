CREATE INDEX "audit_events_action_at_idx" ON "audit_events" USING btree ("action","at");--> statement-breakpoint
CREATE INDEX "audit_events_actor_at_idx" ON "audit_events" USING btree ("actor_id","at");--> statement-breakpoint
CREATE INDEX "audit_events_person_at_idx" ON "audit_events" USING btree ("entity_id","at") WHERE "audit_events"."entity_type" = 'user';--> statement-breakpoint
CREATE INDEX "audit_events_user_at_idx" ON "audit_events" USING btree (("details"->>'userId'),"at") WHERE length("audit_events"."details"->>'userId') = 36;--> statement-breakpoint
CREATE INDEX "audit_events_owner_at_idx" ON "audit_events" USING btree (("details"->>'owner'),"at") WHERE length("audit_events"."details"->>'owner') = 36;--> statement-breakpoint
-- Last, since dropping an index keeps readers out until the migration ends, as making one does not.
DROP INDEX "audit_events_agent_token_idx";--> statement-breakpoint
DROP INDEX "audit_events_actor_idx";