import { type SQL, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { type Database, rowsOf } from "../../src/db/database.ts";
import * as schema from "../../src/db/schema.ts";

/**
 * What becomes of everything the application database holds of content that
 * is deleted for good (`content/deletion.ts`) and of a person who is removed
 * (`identity/removal.ts`), where the database does not see to it by itself.
 *
 * Every table is declared, one of keys and numbers alone too: first what of
 * it no search can look into, then its columns. Every column is asked about
 * but those that cannot hold an id or a word (numbers, times, one of a few
 * fixed words), a row's own `id`, and a foreign key that deletes its row or
 * lets go of what it points at. `test/stored-ids.test.ts` fails on a table
 * or a column `TABLES` lacks. The tests of both deletions fill each column
 * that is said to hold something and each foreign key to what they delete,
 * look for it in every column of every table afterwards, and fail when a
 * column said to hold nothing did, or one not said to be sealed or hashed
 * was.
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

interface Declared {
  /**
   * The columns no search can look into, because what is stored is sealed,
   * hashed, or packed, each with what is under it. An id or a name there is
   * found by nobody, so it is said here, and its column is said to hold
   * something of a person or of content when it does: the tests then look
   * for the stored value itself.
   */
  opaque: Readonly<Record<string, string>>;
  columns: Readonly<Record<string, Place>>;
}

/** A table whose every column can be read. */
const readable = (columns: Record<string, Place> = {}): Declared => ({ opaque: {}, columns });
/** A table with columns nothing can look into: those, and then all of its columns. */
const hiding = (opaque: Record<string, string>, columns: Record<string, Place>): Declared => ({
  opaque,
  columns,
});

const TOKEN = "a random token";

const TABLES: Readonly<Record<string, Declared>> = {
  access_tokens: hiding(
    { token_hash: TOKEN, refresh_family_hash: TOKEN, refresh_hash: TOKEN },
    {
      ...nothing("token_hash scopes datasource_ids last_client"),
      // An app's: where it was sent, and what refreshes it.
      ...nothing("resource sent_to refresh_family_hash refresh_hash"),
      name: OF_A_PERSON,
      collection_ids: OF_CONTENT,
    },
  ),
  agent_clients: hiding({ secret_hash: TOKEN }, nothing("name address redirect_uris secret_hash")),
  agent_codes: hiding(
    { code_hash: TOKEN, challenge: TOKEN },
    {
      ...nothing("code_hash question_id name redirect_uri challenge resource scopes"),
      ...nothing("datasource_ids"),
      collection_ids: OF_CONTENT,
    },
  ),
  agent_usage: readable({ key: OF_A_PERSON }),
  audit_events: readable({
    // A token's id outlives the token here and below: nothing says any more whose it was.
    ...nothing("actor_type action request_id agent_token_id agent_client agent_tool entity_type"),
    actor_id: OF_A_PERSON,
    entity_id: { content: "stays", person: "goes" },
    details: { content: "stays", person: "goes" },
    ip_address: OF_A_PERSON,
  }),
  channel_configs: hiding({ settings: "its secrets" }, nothing("settings")),
  collections: readable({
    ...nothing("description"),
    // A personal collection is called after its person.
    name: OF_A_PERSON,
    sort_key: OF_A_PERSON,
    parent_id: OF_CONTENT,
    personal_owner_id: OF_A_PERSON,
    path: OF_CONTENT,
  }),
  content_grants: readable(),
  dashboard_cards: readable(nothing("content overrides wiring")),
  dashboard_tabs: readable(nothing("name")),
  dashboards: readable({
    ...nothing("name sort_key description parameters"),
    collection_id: OF_CONTENT,
  }),
  data_grants: readable(nothing("schema row_policy")),
  data_sources: hiding(
    { secrets: "its passwords and keys" },
    nothing(
      "name description engine settings secrets time_zone schemas last_sync_error sync_progress",
    ),
  ),
  deliveries: hiding(
    { token_hash: TOKEN, retry_token_hash: TOKEN },
    { ...nothing("job_id outcome token_hash retry_token_hash"), subscription_id: OF_CONTENT },
  ),
  drafts: readable({
    ...nothing("client tool"),
    document: OF_CONTENT,
    uses: OF_CONTENT,
    replaces_id: OF_CONTENT,
    collection_id: OF_CONTENT,
    published_id: OF_CONTENT,
  }),
  execution_waiters: hiding({ key: "a statement and its values" }, nothing("key")),
  fields: readable({
    ...nothing("name display_name description database_type base_type semantic_type"),
    ...nothing("temporal_storage foreign_key display fingerprint edited found"),
  }),
  groups: readable(nothing("name description")),
  identities: readable({ subject: OF_A_PERSON }),
  jobs: readable({
    ...nothing("kind locked_by claim_token last_error"),
    payload: OF_CONTENT,
    dedupe_key: OF_CONTENT,
  }),
  memberships: readable(nothing("origin")),
  provided_attributes: readable(nothing("name")),
  public_links: hiding(
    {
      digest: "the random part of its address",
      sealed_token: "the random part of its address",
      copy: "in it, what it shows and each one's columns",
    },
    {
      ...nothing("digest sealed_token label publication_id ends last_used"),
      maker_id: OF_A_PERSON,
      target_id: OF_CONTENT,
      // An open link to something else that shows it refuses; a stopped one goes.
      copy: OF_CONTENT,
    },
  ),
  query_execution_inputs: hiding(
    { query_hash: "a statement, without its values" },
    nothing("query_hash error_code"),
  ),
  query_executions: hiding(
    { query_hash: "a statement, without its values" },
    {
      ...nothing("context query_hash error_code cut reading_id publication_id"),
      ...nothing("agent_token_id agent_client agent_tool"),
      public_link_id: OF_CONTENT,
    },
  ),
  questions: readable({
    ...nothing("name sort_key description read_tables visualization result_columns"),
    collection_id: OF_CONTENT,
    query: HOLDS_CONTENT,
    reads_basis: HOLDS_CONTENT,
    built_on: HOLDS_CONTENT,
  }),
  rate_limits: hiding(
    { key: "who or what address tried; gone within a day of the last try" },
    nothing("key"),
  ),
  recent_views: readable({ entity_id: OF_CONTENT }),
  revisions: readable({
    ...nothing("note agent_token_id"),
    entity_id: OF_CONTENT,
    // A dashboard that stays keeps its older versions, which show the card that was there.
    snapshot: { content: "stays" },
  }),
  sendings: readable({
    ...nothing("job_id item_kind"),
    subscription_id: OF_CONTENT,
    requested_by: OF_A_PERSON,
    item_id: OF_CONTENT,
  }),
  servers: readable(nothing("release")),
  sessions: hiding(
    { token_hash: TOKEN },
    { ...nothing("token_hash method user_agent"), ip_address: OF_A_PERSON },
  ),
  // How far through the trash its emptying has come.
  settings: readable({ ...nothing("key"), value: OF_CONTENT }),
  shared_executions: hiding(
    {
      key: "a statement and its values",
      error: "why it failed, for the runs that wait on it: gone in minutes",
    },
    nothing("key server_id claim_token entry_id error"),
  ),
  sign_in_providers: hiding(
    { secret: "its client secret" },
    {
      ...nothing("type name slug settings secret"),
      ...nothing("admission group_mappings attribute_mappings"),
    },
  ),
  // Lives for minutes; where to go afterwards is a path in the app.
  sign_in_transactions: hiding(
    {
      state_hash: TOKEN,
      verifier: TOKEN,
      binding_hash: TOKEN,
      answer: "what a provider said of the administrator trying it: gone with them, or in minutes",
    },
    nothing("state_hash nonce verifier return_to binding_hash answer"),
  ),
  sign_in_answers: hiding(
    { answer_hash: "the ID a provider gave one answer of its own" },
    nothing("answer_hash"),
  ),
  source_shares: readable(),
  stored_result_chunks: hiding({ data: "rows a question read" }, { data: OF_CONTENT }),
  stored_results: hiding({ key: "a statement and its values" }, nothing("key")),
  subscription_stops: readable(),
  subscriptions: readable({
    ...nothing("zone result owner_result job_id"),
    owner_id: OF_A_PERSON,
    spec: { content: "goes", person: "goes" },
  }),
  synced_copies: hiding(
    { working: "in it, the settings its round began with" },
    nothing("file folder scope marks working superseded last_run stop_job_id claim"),
  ),
  tables: readable({
    ...nothing("schema name display_name description partition_key sort_key main_time"),
    ...nothing("edited found"),
    uploaded_by: OF_A_PERSON,
  }),
  upload_grants: readable(),
  upload_settings: readable(),
  uploads: hiding(
    { plan: "in it, its files and what a publication was shown" },
    { ...nothing("file_name table_id physical name plan error"), user_id: OF_A_PERSON },
  ),
  user_tokens: hiding({ token_hash: TOKEN }, nothing("token_hash")),
  users: hiding(
    { password_hash: "their password" },
    {
      email: OF_A_PERSON,
      name: OF_A_PERSON,
      sort_key: OF_A_PERSON,
      attributes: OF_A_PERSON,
      password_hash: OF_A_PERSON,
    },
  ),
};

/** The same by `table.column`. */
export const STORED_IDS: Readonly<Record<string, Place>> = Object.fromEntries(
  Object.entries(TABLES).flatMap(([table, { columns }]) =>
    Object.entries(columns).map(([column, place]) => [`${table}.${column}`, place]),
  ),
);

/** The columns nothing can look into, by `table.column`. */
export const OPAQUE: ReadonlySet<string> = new Set(
  Object.entries(TABLES).flatMap(([table, { opaque }]) =>
    Object.keys(opaque).map((column) => `${table}.${column}`),
  ),
);

/** Types that hold neither an id nor a word. */
const NO_ID =
  /^(bigint|bigserial|boolean|date|double precision|integer|interval|numeric|real|serial|smallint|time|timestamp)\b/;

const BINARY = "bytea";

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
      } else if (type === BINARY) asked.set(place, `${type}, which nothing can look into`);
      else asked.set(place, `${type}, which can hold an id no foreign key looks after`);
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

A table is said to be readable(columns), or hiding(opaque, columns) when any of its columns is sealed,
hashed, or packed. No test finds an id or a name in one of those, so say of each what is under it, and
when that is something of either, say so of the column too and have the stored value looked for:
leaver() returns it among \`says\`, an arrangement among \`gone\`.
`;

/**
 * Tables and columns the schema has and the list lacks, each with why it is
 * asked about, and binary columns the list does not say what is in.
 */
export function undecided(tables: readonly unknown[] = Object.values(schema)): string[] {
  const missing: string[] = [];
  const asked = askedAbout(tables);
  for (const table of tables) {
    if (!(table instanceof PgTable)) continue;
    const { name, columns } = getTableConfig(table);
    if (!Object.hasOwn(TABLES, name)) {
      missing.push(`${name}: a table of which nothing is said, not what it hides either`);
    }
    for (const column of columns) {
      const place = `${name}.${column.name}`;
      const why = asked.get(place);
      if (why === undefined) continue;
      if (!Object.hasOwn(STORED_IDS, place)) missing.push(`${place}: ${why}`);
      else if (column.getSQLType() === BINARY && !OPAQUE.has(place)) {
        missing.push(`${place}: ${why}, and what is in it is not said`);
      }
    }
  }
  return missing;
}

/** The tables whose rows each deletion deletes by themselves. */
const DELETED = {
  person: ["users"],
  content: ["collections", "dashboards", "questions"],
};

/** The columns with a foreign key to what a deletion deletes, as `table.column`. */
export function keysTo(
  side: "content" | "person",
  tables: readonly unknown[] = Object.values(schema),
): string[] {
  return tables.flatMap((table) => {
    if (!(table instanceof PgTable)) return [];
    const { name, foreignKeys } = getTableConfig(table);
    return foreignKeys.flatMap((key) => {
      const { columns, foreignTable } = key.reference();
      return DELETED[side].includes(getTableConfig(foreignTable).name)
        ? columns.map((column) => `${name}.${column.name}`)
        : [];
    });
  });
}

/** Where to put something of a person, or an id of content, so that a deletion is seen to take it. */
const FILLED_BY = {
  person: "leaver() in test/removal.test.ts",
  content: "the arrangements in test/deletion.test.ts",
};

/**
 * What the places that held something of a person, or an id of content,
 * before the deletions of a test (`whereWritten`) show the list to be wrong
 * or untried about, and what those that held a sealed or hashed value
 * (`whereHidden`) show it not to say.
 */
export function contradicted(
  side: "content" | "person",
  filled: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
  tables: readonly unknown[] = Object.values(schema),
): string[] {
  const asked = askedAbout(tables);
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
  const unkeyed = keysTo(side, tables).flatMap((place) =>
    filled.has(place)
      ? []
      : [
          `${place} points at a row the deletion deletes, and never did here: have ${FILLED_BY[side]} fill it`,
        ],
  );
  const unopened = [...hidden].flatMap((place) =>
    OPAQUE.has(place)
      ? []
      : [
          `${place} held a sealed or hashed value, and test/support/stored-ids.ts does not say of what`,
        ],
  );
  return [...new Set([...untried, ...unkeyed]), ...unsaid, ...unopened];
}

/**
 * Every column of the database, of any table and type, that holds one of
 * these texts anywhere in a value, as `table.column`. A binary value is
 * looked in as hex (`inHex`).
 */
export function whereWritten(db: Database, sought: readonly string[]): Promise<string[]> {
  const patterns = sql.param(sought.map((text) => `%${text}%`));
  return columnsWhere(db, (value) => sql`${value} ilike any(${patterns}::text[])`);
}

/**
 * Spells these ids in capitals in every document, and in what Activity's
 * events are about, as one that a request spelled so may have been kept.
 * What the server writes itself (a column of ids, a job's key) is in the
 * database's letters always. Answers the columns that held one.
 */
export async function inCapitals(db: Database, ids: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const { table, column, type } of await columnsOf(db)) {
    const at = `${table}.${column}`;
    if (type !== "jsonb" && at !== "audit_events.entity_id") continue;
    const name = sql.identifier(column);
    const spelled = ids.reduce(
      (value, id) => sql`replace(${value}, ${id}, ${id.toUpperCase()})`,
      sql`${name}::text`,
    );
    const rows = rowsOf(
      await db.execute(sql`
        update ${sql.identifier(table)} set ${name} = (${spelled})::${sql.raw(type)}
        where ${name}::text like any(${sql.param(ids.map((id) => `%${id}%`))}::text[])
        returning 1 as one`),
    );
    if (rows.length > 0) found.push(at);
  }
  return found;
}

/** Bytes as `whereWritten` looks for them. */
export const inHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * Every column that holds a value sealed by the secret box
 * (`platform/secret-box.ts`), or a digest as Novi writes them, whole or as a
 * value in a document.
 */
export function whereHidden(db: Database): Promise<string[]> {
  return columnsWhere(
    db,
    (value) => sql`${value} ~ '(^|[":])(nv1\\.[0-9a-f]{16}\\.[^"]+|[0-9a-f]{64})($|")'`,
  );
}

/**
 * The columns with a value the condition holds of, read from the database's
 * own catalog, so a table nobody listed is looked in too.
 */
async function columnsWhere(db: Database, holds: (value: SQL) => SQL): Promise<string[]> {
  const found: string[] = [];
  for (const { table, column, type } of await columnsOf(db)) {
    const name = sql.identifier(column);
    const value = type === BINARY ? sql`encode(${name}, 'hex')` : sql`${name}::text`;
    const [row] = rowsOf(
      await db.execute(sql`
        select exists (
          select 1 from ${sql.identifier(table)} where ${holds(value)}
        ) as found`),
    );
    if (row?.found === true) found.push(`${table}.${column}`);
  }
  return found.sort();
}

/** Every column of the database, from its own catalog. */
async function columnsOf(db: Database): Promise<{ table: string; column: string; type: string }[]> {
  const rows = rowsOf(
    await db.execute(sql`
      select c.table_name as "table", c.column_name as "column", c.data_type as "type"
      from information_schema.columns c
      join information_schema.tables t
        on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      order by c.table_name, c.ordinal_position`),
  );
  return rows.map(({ table, column, type }) => ({
    table: String(table),
    column: String(column),
    type: String(type),
  }));
}
