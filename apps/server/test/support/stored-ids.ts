import { sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { type Database, rowsOf } from "../../src/db/database.ts";
import * as schema from "../../src/db/schema.ts";

/**
 * Where the application database can hold an id that no foreign key guards:
 * every `uuid`, `uuid[]`, and `jsonb` column without one, and the `text`
 * columns that hold ids. Deleting content for good
 * (`content/deletion.ts`) and removing a person (`identity/removal.ts`)
 * must do something about each that can name what goes.
 *
 * **Adding a column?** Add it here. If it can hold the id of a question, a
 * dashboard, or a collection (`content`), or of a person (`person`), say
 * what becomes of it and make the deletion do so; the tests that read this
 * then ask to see it filled before a deletion and empty after.
 */
export interface Place {
  /** What its ids may be of; neither, for ids of something else or none at all. */
  content?: Fate;
  person?: Fate;
}

/**
 * What a deletion does with an id there: takes the row, or the id out of a
 * row that stays; refuses, when a row that stays holds it; or keeps it, as
 * a record of what was.
 */
export type Fate = "goes" | "refuses" | "stays";

const NEITHER: Place = {};

export const STORED_IDS: Readonly<Record<string, Place>> = {
  "users.attributes": { person: "goes" },
  "sign_in_providers.settings": NEITHER,
  "sign_in_providers.admission": NEITHER,
  "sign_in_providers.group_mappings": NEITHER,
  "sign_in_providers.attribute_mappings": NEITHER,
  "data_sources.settings": NEITHER,
  "data_sources.secrets": NEITHER,
  "data_sources.schemas": NEITHER,
  "data_sources.sync_progress": NEITHER,
  "synced_copies.scope": NEITHER,
  "synced_copies.marks": NEITHER,
  "synced_copies.working": NEITHER,
  "synced_copies.superseded": NEITHER,
  "synced_copies.last_run": NEITHER,
  "synced_copies.stop_job_id": NEITHER,
  "tables.uploaded_by": { person: "goes" },
  "tables.partition_key": NEITHER,
  "tables.sort_key": NEITHER,
  "tables.edited": NEITHER,
  "tables.found": NEITHER,
  "fields.foreign_key": NEITHER,
  "fields.display": NEITHER,
  "fields.fingerprint": NEITHER,
  "fields.edited": NEITHER,
  "fields.found": NEITHER,
  "collections.personal_owner_id": { person: "goes" },
  "collections.path": { content: "goes" },
  "dashboards.parameters": NEITHER,
  "questions.query": { content: "refuses" },
  "questions.read_tables": NEITHER,
  "questions.reads_basis": { content: "refuses" },
  "questions.built_on": { content: "refuses" },
  "questions.visualization": NEITHER,
  "questions.result_columns": NEITHER,
  "dashboard_cards.content": NEITHER,
  "dashboard_cards.overrides": NEITHER,
  "dashboard_cards.wiring": NEITHER,
  "recent_views.entity_id": { content: "goes" },
  "revisions.entity_id": { content: "goes" },
  // A dashboard that stays keeps its older versions, which show the card that was there.
  "revisions.snapshot": { content: "stays" },
  // A token's id, which outlives the token everywhere: nothing says any more whose it was.
  "revisions.agent_token_id": NEITHER,
  "data_grants.row_policy": NEITHER,
  "settings.value": NEITHER,
  "jobs.payload": { content: "goes" },
  "audit_events.actor_id": { person: "goes" },
  "audit_events.entity_id": { content: "stays", person: "goes" },
  "audit_events.details": { content: "stays", person: "goes" },
  "audit_events.agent_token_id": NEITHER,
  "public_links.target_id": { content: "goes" },
  "public_links.publication_id": NEITHER,
  // An open link to something else that shows it refuses; a stopped one goes.
  "public_links.copy": { content: "goes" },
  "query_executions.reading_id": NEITHER,
  "query_executions.public_link_id": NEITHER,
  "query_executions.publication_id": NEITHER,
  "query_executions.agent_token_id": NEITHER,
  "access_tokens.datasource_ids": NEITHER,
  "access_tokens.collection_ids": { content: "goes" },
  "drafts.document": { content: "goes" },
  "drafts.uses": { content: "goes" },
  "drafts.replaces_id": { content: "goes" },
  "drafts.collection_id": { content: "goes" },
  "drafts.published_id": { content: "goes" },
  "agent_usage.key": { person: "goes" },
  "shared_executions.entry_id": NEITHER,
  "uploads.user_id": { person: "goes" },
  "uploads.table_id": NEITHER,
  "uploads.plan": NEITHER,
  "channel_configs.settings": NEITHER,
  "subscriptions.spec": { content: "goes", person: "goes" },
  "subscriptions.job_id": NEITHER,
  "sendings.job_id": NEITHER,
  "sendings.subscription_id": NEITHER,
  "sendings.requested_by": { person: "goes" },
  "sendings.item_id": { content: "goes" },
  "deliveries.job_id": NEITHER,
  "deliveries.subscription_id": NEITHER,
};

/** Every column of the schema that can hold an id and has no foreign key, but each table's own. */
export function unguardedColumns(): string[] {
  const found: string[] = [];
  for (const table of Object.values(schema)) {
    if (!(table instanceof PgTable)) continue;
    const { name, columns, foreignKeys } = getTableConfig(table);
    const guarded = new Set(
      foreignKeys.flatMap((key) => key.reference().columns.map((column) => column.name)),
    );
    for (const column of columns) {
      const holds = ["uuid", "uuid[]", "jsonb"].includes(column.getSQLType());
      if (holds && column.name !== "id" && !guarded.has(column.name)) {
        found.push(`${name}.${column.name}`);
      }
    }
  }
  return found.sort();
}

/** Every column of the schema, as `table.column`. */
export function allColumns(): Set<string> {
  return new Set(
    Object.values(schema).flatMap((table) => {
      if (!(table instanceof PgTable)) return [];
      const { name, columns } = getTableConfig(table);
      return columns.map((column) => `${name}.${column.name}`);
    }),
  );
}

/**
 * Every column of the database, of any table and type but binary, that
 * holds one of these texts anywhere in a value, as `table.column`: read
 * from the database's own catalog, so a table nobody listed is looked in
 * too.
 */
export async function whereWritten(db: Database, sought: readonly string[]): Promise<string[]> {
  const columns = rowsOf(
    await db.execute(sql`
      select c.table_name as "table", c.column_name as "column"
      from information_schema.columns c
      join information_schema.tables t
        on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.data_type <> 'bytea'
      order by c.table_name, c.ordinal_position`),
  );
  const found: string[] = [];
  const patterns = sql.param(sought.map((text) => `%${text}%`));
  for (const { table, column } of columns) {
    const [row] = rowsOf(
      await db.execute(sql`
        select exists (
          select 1 from ${sql.identifier(String(table))}
          where ${sql.identifier(String(column))}::text ilike any(${patterns}::text[])
        ) as found`),
    );
    if (row?.found === true) found.push(`${String(table)}.${String(column)}`);
  }
  return found.sort();
}
