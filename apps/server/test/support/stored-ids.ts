import { sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { type Database, rowsOf } from "../../src/db/database.ts";
import * as schema from "../../src/db/schema.ts";

/**
 * What becomes of everything the application database holds of content that
 * is deleted for good (`content/deletion.ts`) and of a person who is removed
 * (`identity/removal.ts`), where the database does not see to it by itself.
 *
 * Every column of every table is asked about but those that cannot hold an
 * id or a word (numbers, times, binary data, one of a few fixed words), a
 * row's own `id`, and a foreign key that deletes its row or lets go of what
 * it points at. `test/stored-ids.test.ts` fails on a column `TABLES` lacks.
 * The tests of both deletions fill each column that is said to hold
 * something, look for it in every column of every table afterwards, and
 * fail when a column said to hold nothing did.
 */
export interface Place {
  /**
   * An id of a question, dashboard, or collection, or of what goes with one
   * (a subscription, a public link, a draft, a token): the deletion takes
   * the row or the id out of it; is refused while the row is there; or
   * leaves it, as a record of what was.
   */
  content?: "goes" | "refuses" | "stays";
  /** A person's id, or what says who they are: nothing of it stays. */
  person?: "goes";
}

const OF_CONTENT: Place = { content: "goes" };
const HOLDS_CONTENT: Place = { content: "refuses" };
const OF_A_PERSON: Place = { person: "goes" };

/**
 * Columns in which Novi puts neither. What people type (a name, a
 * description, a file's name) is among them: it is theirs to change, and
 * `docs/running.md` says it stays.
 */
const nothing = (columns: string): Record<string, Place> =>
  Object.fromEntries(columns.split(" ").map((column) => [column, {}]));

const TABLES: Readonly<Record<string, Readonly<Record<string, Place>>>> = {
  access_tokens: {
    ...nothing("token_hash scopes datasource_ids last_client"),
    name: OF_A_PERSON,
    collection_ids: OF_CONTENT,
  },
  agent_clients: nothing("name"),
  agent_usage: { key: OF_A_PERSON },
  audit_events: {
    // A token's id outlives the token here and below: nothing says any more whose it was.
    ...nothing("actor_type action request_id agent_token_id agent_client agent_tool entity_type"),
    actor_id: OF_A_PERSON,
    entity_id: { content: "stays", person: "goes" },
    details: { content: "stays", person: "goes" },
    ip_address: OF_A_PERSON,
  },
  channel_configs: nothing("settings"),
  collections: {
    ...nothing("description"),
    // A personal collection is called after its person.
    name: OF_A_PERSON,
    sort_key: OF_A_PERSON,
    parent_id: OF_CONTENT,
    personal_owner_id: OF_A_PERSON,
    path: OF_CONTENT,
  },
  dashboard_cards: nothing("content overrides wiring"),
  dashboard_tabs: nothing("name"),
  dashboards: { ...nothing("name sort_key description parameters"), collection_id: OF_CONTENT },
  data_grants: nothing("schema row_policy"),
  data_sources: nothing(
    "name description engine settings secrets time_zone schemas last_sync_error sync_progress",
  ),
  deliveries: {
    ...nothing("job_id outcome token_hash retry_token_hash"),
    subscription_id: OF_CONTENT,
  },
  drafts: {
    ...nothing("client tool"),
    document: OF_CONTENT,
    uses: OF_CONTENT,
    replaces_id: OF_CONTENT,
    collection_id: OF_CONTENT,
    published_id: OF_CONTENT,
  },
  // Keys of statements and results are keyed digests: here, and in the next few.
  execution_waiters: nothing("key"),
  shared_executions: nothing("key server_id claim_token entry_id error"),
  stored_results: nothing("key"),
  query_execution_inputs: nothing("query_hash error_code"),
  query_executions: {
    ...nothing("context query_hash error_code reading_id publication_id"),
    ...nothing("agent_token_id agent_client agent_tool"),
    public_link_id: OF_CONTENT,
  },
  fields: {
    ...nothing("name display_name description database_type base_type semantic_type"),
    ...nothing("temporal_storage foreign_key display fingerprint edited found"),
  },
  groups: nothing("name description"),
  identities: { subject: OF_A_PERSON },
  jobs: {
    ...nothing("kind locked_by claim_token last_error"),
    payload: OF_CONTENT,
    dedupe_key: OF_CONTENT,
  },
  memberships: nothing("origin"),
  provided_attributes: nothing("name"),
  public_links: {
    ...nothing("digest label publication_id ends last_used"),
    maker_id: OF_A_PERSON,
    target_id: OF_CONTENT,
    // An open link to something else that shows it refuses; a stopped one goes.
    copy: OF_CONTENT,
  },
  questions: {
    ...nothing("name sort_key description read_tables visualization result_columns"),
    collection_id: OF_CONTENT,
    query: HOLDS_CONTENT,
    reads_basis: HOLDS_CONTENT,
    built_on: HOLDS_CONTENT,
  },
  // Who tried to sign in is hashed, and gone within a day.
  rate_limits: nothing("key"),
  recent_views: { entity_id: OF_CONTENT },
  revisions: {
    ...nothing("note agent_token_id"),
    entity_id: OF_CONTENT,
    // A dashboard that stays keeps its older versions, which show the card that was there.
    snapshot: { content: "stays" },
  },
  sendings: {
    ...nothing("job_id item_kind"),
    subscription_id: OF_CONTENT,
    requested_by: OF_A_PERSON,
    item_id: OF_CONTENT,
  },
  servers: nothing("release"),
  // Deactivating someone ends their sessions, before they can be removed.
  sessions: nothing("token_hash method ip_address user_agent"),
  // How far through the trash its emptying has come.
  settings: { ...nothing("key"), value: OF_CONTENT },
  sign_in_providers: {
    ...nothing("type name slug settings secret"),
    ...nothing("admission group_mappings attribute_mappings"),
  },
  // Lives for minutes; where to go afterwards is a path in the app.
  sign_in_transactions: nothing("state_hash nonce verifier return_to binding_hash"),
  subscriptions: {
    ...nothing("zone result owner_result job_id"),
    owner_id: OF_A_PERSON,
    spec: { content: "goes", person: "goes" },
  },
  synced_copies: nothing("file folder scope marks working superseded last_run stop_job_id claim"),
  tables: {
    ...nothing("schema name display_name description partition_key sort_key edited found"),
    uploaded_by: OF_A_PERSON,
  },
  uploads: { ...nothing("file_name table_id physical name plan error"), user_id: OF_A_PERSON },
  user_tokens: nothing("token_hash"),
  users: {
    ...nothing("password_hash"),
    email: OF_A_PERSON,
    name: OF_A_PERSON,
    sort_key: OF_A_PERSON,
    attributes: OF_A_PERSON,
  },
};

/** The same by `table.column`. */
export const STORED_IDS: Readonly<Record<string, Place>> = Object.fromEntries(
  Object.entries(TABLES).flatMap(([table, columns]) =>
    Object.entries(columns).map(([column, place]) => [`${table}.${column}`, place]),
  ),
);

/** Types that hold neither an id nor a word. Binary data is sealed or packed: nothing refers from it. */
const NO_ID =
  /^(bigint|bigserial|boolean|bytea|date|double precision|integer|interval|numeric|real|serial|smallint|time|timestamp)\b/;

/**
 * The columns of the schema the database does not see to by itself, as
 * `table.column`, each with why it is asked about.
 */
export function askedAbout(
  tables: readonly unknown[] = Object.values(schema),
): Map<string, string> {
  const asked = new Map<string, string>();
  for (const table of tables) {
    if (!(table instanceof PgTable)) continue;
    const { name, columns, foreignKeys } = getTableConfig(table);
    const seenTo = new Set<string>();
    const refusing = new Map<string, string>();
    for (const key of foreignKeys) {
      const { columns: from, foreignTable } = key.reference();
      for (const column of from) {
        if (key.onDelete === "cascade" || (key.onDelete === "set null" && !column.notNull)) {
          seenTo.add(column.name);
        } else refusing.set(column.name, getTableConfig(foreignTable).name);
      }
    }
    for (const column of columns) {
      const place = `${name}.${column.name}`;
      const type = column.getSQLType();
      const target = refusing.get(column.name);
      if (target !== undefined) {
        asked.set(
          place,
          `its foreign key refuses to let go of a row of ${target} while this one is there ` +
            '(onDelete "cascade" or "set null" settles it)',
        );
      } else if (seenTo.has(column.name) || column.name === "id") continue;
      else if (NO_ID.test(type) || (column.enumValues ?? []).length > 0) continue;
      else if (type.startsWith("text")) {
        asked.set(place, `${type}, which can be an id, or say who someone is`);
      } else asked.set(place, `${type}, which can hold an id no foreign key looks after`);
    }
  }
  return asked;
}

/** What to do about a column the list lacks. */
export const DECIDE = `The database has columns nobody has decided about. For each, what becomes of what it
holds when a person is removed for good, and when a question, a dashboard, or a collection is
deleted for good? Say it under its table in test/support/stored-ids.ts:

  nothing("column")   Novi never puts an id of one there, nor anything that says who someone is
  OF_A_PERSON         removing them deletes the row or takes them out: make identity/removal.ts do
                      it, and have leaver() in test/removal.test.ts put them there
  OF_CONTENT          deleting it deletes the row or takes the id out: make content/deletion.ts do
                      it, and have the arrangements in test/deletion.test.ts put one there
  HOLDS_CONTENT       it is not deleted while a row that stays names it: planDeletion says so
  { content: "stays" }  a record of what was, which docs/architecture.md then says stays
`;

/** Columns the schema has and the list lacks, each with why it is asked about. */
export function undecided(tables?: readonly unknown[]): string[] {
  return [...askedAbout(tables)]
    .filter(([place]) => !(place in STORED_IDS))
    .map(([place, why]) => `${place}: ${why}`);
}

/** Where to put something of a person, or an id of content, so that a deletion is seen to take it. */
const FILLED_BY = {
  person: "leaver() in test/removal.test.ts",
  content: "the arrangements in test/deletion.test.ts",
};

/**
 * What the places that held something of a person, or an id of content,
 * before the deletions of a test (`whereWritten`) show the list to be wrong
 * or untried about.
 */
export function contradicted(side: "content" | "person", filled: ReadonlySet<string>): string[] {
  const asked = askedAbout();
  const untried = Object.entries(STORED_IDS).flatMap(([place, says]) =>
    says[side] === undefined || filled.has(place)
      ? []
      : [`${place} is said to hold one, and never did here: have ${FILLED_BY[side]} fill it`],
  );
  const unsaid = [...filled].flatMap((place) =>
    !asked.has(place) || STORED_IDS[place]?.[side] !== undefined
      ? []
      : [`${place} held one, and test/support/stored-ids.ts says it never does`],
  );
  return [...untried, ...unsaid];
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
