/**
 * What a part of a search of tables costs on a large catalog: 100,000
 * tables in 200 schemas of one data source, on a real PostgreSQL (the one
 * the tests use: `scripts/postgres-test-server.mjs`, or the server
 * `NOVI_TEST_POSTGRES_URL` names, where it makes a database of its own and
 * drops it). Each part is read as the route reads it, by an administrator
 * and by someone whose groups are granted three of the schemas, for words
 * that match every table, some, one, and none; the median and the
 * slowest of twenty are told, of the first part and of the one after it.
 *
 *   node apps/server/scripts/measure-table-search.ts
 */
import { randomBytes } from "node:crypto";
import { EVERYONE_GROUP_ID, newId } from "@novi/core";
import { sql } from "drizzle-orm";
import pg from "pg";
import { setup, teardown } from "../../../scripts/postgres-test-server.mjs";
import { accessFor } from "../src/access/checker.ts";
import { searchTables } from "../src/datasources/metadata.ts";
import { openPostgresDatabase } from "../src/db/database.ts";
import { dataGrants, dataSources, groups, tables } from "../src/db/schema.ts";
import { builtinEngines, createEngineRegistry } from "../src/engines.ts";
import type { UserSubject } from "../src/identity/subject.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";

const SCHEMAS = 200;
const TABLES_EACH = 500;
const GRANTED = [17, 90, 163];
const PASSES = 20;

/** Words as names of tables hold them; "orders" is in one table in twenty. */
const SUBJECTS =
  "orders customers invoices payments refunds shipments products vendors sessions events campaigns leads contracts tickets employees budgets forecasts returns warehouses subscriptions".split(
    " ",
  );
const KINDS = ["daily", "history", "staging", "snapshot", "summary"];

const WORDS: readonly [what: string, words: string][] = [
  ["every table", "s"],
  ["one table in twenty", "orders"],
  ["one table", "orders_daily_017_400"],
  ["no table", "zebra"],
];

const list = (values: readonly string[]) => `array[${values.map((v) => `'${v}'`).join(", ")}]`;

/** Every table in one statement: subject and kind by its number, its schema by hundreds. */
async function fill(client: pg.Client, datasourceId: string) {
  await client.query(
    `insert into tables (id, datasource_id, schema, name, display_name, kind, row_estimate, edited)
     select gen_random_uuid(), $1, 'area_' || lpad(s::text, 3, '0'), made.name,
            initcap(replace(made.name, '_', ' ')), 'table', 1000 * t, '[]'::jsonb
     from generate_series(0, ${SCHEMAS - 1}) s
     cross join generate_series(0, ${TABLES_EACH - 1}) t
     cross join lateral (select
       (${list(SUBJECTS)})[1 + t % ${SUBJECTS.length}] || '_' ||
       (${list(KINDS)})[1 + (t / ${SUBJECTS.length}) % ${KINDS.length}] || '_' ||
       lpad(s::text, 3, '0') || '_' || lpad(t::text, 3, '0') as name) made`,
    [datasourceId],
  );
  // As autovacuum leaves a catalog that was synced a while ago.
  await client.query("vacuum analyze tables");
}

const person = (name: string, isAdmin: boolean, groupIds: string[]): UserSubject => ({
  type: "user",
  userId: newId(),
  email: `${name}@example.com`,
  name,
  groupIds: new Set([EVERYONE_GROUP_ID, ...groupIds]),
  isAdmin,
  attributes: {},
  personalCollectionId: newId(),
  sessionId: null,
  invocation: null,
});

/** The median and the slowest of the passes, after one that is not counted. */
async function timed<T>(read: () => Promise<T>): Promise<{ last: T; told: string }> {
  let last = await read();
  const took: number[] = [];
  for (let pass = 0; pass < PASSES; pass++) {
    const started = performance.now();
    last = await read();
    took.push(performance.now() - started);
  }
  took.sort((a, b) => a - b);
  const median = took[Math.floor(took.length / 2)] ?? 0;
  const slowest = took.at(-1) ?? 0;
  return { last, told: `${median.toFixed(0)} ms (slowest ${slowest.toFixed(0)} ms)` };
}

async function measure(url: string) {
  const handle = await openPostgresDatabase(url, { name: "novi-measure" });
  const client = new pg.Client({ connectionString: url });
  try {
    await handle.migrate();
    await client.connect();
    const { db } = handle;
    const datasourceId = newId();
    const groupId = newId();
    await db.insert(dataSources).values({
      id: datasourceId,
      name: "Warehouse",
      engine: "postgres",
      settings: {},
      secrets: {},
    });
    await db.insert(groups).values({ id: groupId, name: "Finance" });
    await db.insert(dataGrants).values(
      GRANTED.map((schema) => ({
        id: newId(),
        groupId,
        datasourceId,
        scope: "schema" as const,
        schema: `area_${String(schema).padStart(3, "0")}`,
        level: "query" as const,
      })),
    );
    await fill(client, datasourceId);
    const [counted] = await db.select({ n: sql<number>`count(*)::int` }).from(tables);
    const size = await client.query<{ size: string }>(
      "select pg_size_pretty(pg_table_size('tables')) as size",
    );
    console.log(`${counted?.n} tables in ${SCHEMAS} schemas, ${size.rows[0]?.size} as stored.`);

    const services = {
      db,
      secrets: createSecretBox([randomBytes(32)]),
      engines: createEngineRegistry(builtinEngines()),
    };
    const readers = [
      ["an administrator", person("admin", true, [])],
      [`granted ${GRANTED.length} schemas`, person("finance", false, [groupId])],
    ] as const;
    for (const [who, subject] of readers) {
      for (const [what, q] of WORDS) {
        // A checker of its own for each part, as each request has: it reads the grants again.
        const part = (cursor?: string) =>
          searchTables(services, accessFor(services, subject), { q, cursor });
        const first = await timed(() => part());
        const cursor = first.last.nextCursor;
        const next = cursor === null ? null : await timed(() => part(cursor));
        console.log(
          `${who.padEnd(20)} ${what.padEnd(20)} ${String(first.last.tables.length).padStart(3)} found, first part ${first.told}${next ? `, next part ${next.told}` : ""}`,
        );
      }
    }
  } finally {
    await client.end().catch(() => {});
    await handle.close();
  }
}

const provided: { url: string | null; version: string | null; reason: string | null } = {
  url: null,
  version: null,
  reason: null,
};
await setup({ provide: (_key: string, value: object) => Object.assign(provided, value) });
if (provided.url === null) {
  console.error(provided.reason);
  process.exit(1);
}
const name = `novi_measure_${randomBytes(6).toString("hex")}`;
const target = new URL(provided.url);
target.pathname = `/${name}`;
const admin = new pg.Client({ connectionString: provided.url });
try {
  await admin.connect();
  console.log(provided.version ?? "The PostgreSQL server NOVI_TEST_POSTGRES_URL names.");
  await admin.query(`create database "${name}"`);
  try {
    await measure(target.toString());
  } finally {
    await admin.query(`drop database if exists "${name}" with (force)`);
  }
} finally {
  await admin.end().catch(() => {});
  await teardown();
}
