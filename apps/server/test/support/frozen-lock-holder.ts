import { sql } from "drizzle-orm";
import { openPostgresDatabase } from "../../src/db/database.ts";
import { SHARES_LOCK_SPACE } from "../../src/pipeline/shares.ts";

/**
 * A server stopped inside a rebalance, for the PostgreSQL tests:
 * `node frozen-lock-holder.ts <url> <data source id>` opens the database as
 * a server does (with its session limits), begins a transaction, takes the
 * source's lock as a rebalance does, prints `LOCKED`, and goes no further.
 * The test then stops the process (SIGSTOP) where it stands.
 */

const [url, datasourceId] = process.argv.slice(2);
if (url === undefined || datasourceId === undefined) {
  throw new Error("Give the database's URL and the data source's id.");
}
const database = await openPostgresDatabase(url, { name: "novi-frozen", poolSize: 1 });
await database.db.transaction(async (tx) => {
  await tx.execute(
    sql`select pg_advisory_xact_lock(${SHARES_LOCK_SPACE}, hashtext(${datasourceId}))`,
  );
  process.stdout.write("LOCKED\n");
  await new Promise(() => {});
});
