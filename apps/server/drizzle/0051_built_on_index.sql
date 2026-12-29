ALTER INDEX "questions_built_on_idx" SET (fastupdate = off);--> statement-breakpoint
-- What waits beside the index already is put into it here, since nothing else may ever do it.
SELECT gin_clean_pending_list('questions_built_on_idx');