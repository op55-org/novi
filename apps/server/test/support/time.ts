import { sql } from "drizzle-orm";
import type { Database } from "../../src/db/database.ts";
import { interval } from "../../src/db/now.ts";
import type { ManualClock } from "./server.ts";

/**
 * The times kept on the database's clock (`src/db/now.ts`), by table: what
 * `elapse` moves back, so that to everything comparing them with the
 * database's `now()`, that clock seems to have moved on. A time written on
 * the database's clock is added here with the code that writes it.
 */
const ON_THE_DATABASE_CLOCK: Readonly<Record<string, readonly string[]>> = {
  sessions: ["created_at", "last_seen_at", "expires_at"],
  user_tokens: ["created_at", "expires_at"],
  sign_in_transactions: ["created_at", "expires_at", "consumed_at"],
  sign_in_answers: ["expires_at"],
  rate_limits: ["window_start"],
  users: ["last_sign_in_at", "sessions_ended_at"],
};

/**
 * Lets `ms` pass for a test server: its own clock moves on by `ms`, and
 * every time kept on the database's clock moves back by as much. The one
 * way the tests move time, whichever clock what they test is on.
 */
export async function elapse(
  server: { clock: ManualClock; services: { db: Database } },
  ms: number,
): Promise<void> {
  server.clock.advance(ms);
  for (const [table, columns] of Object.entries(ON_THE_DATABASE_CLOCK)) {
    const moved = columns.map(
      (column) => sql`${sql.identifier(column)} = ${sql.identifier(column)} - ${interval(ms)}`,
    );
    await server.services.db.execute(
      sql`update ${sql.identifier(table)} set ${sql.join(moved, sql`, `)}`,
    );
  }
}
