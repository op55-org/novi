import {
  baseTypeSchema,
  type Field,
  type FieldDisplay,
  type FieldEdit,
  type FieldRef,
  type FieldState,
  type FieldVisibility,
  fieldEditSchema,
  fieldStateSchema,
  type InstanceSettings,
  jsonSchema,
  NoviError,
  sameFieldState,
  sameTableState,
  type TableAccess,
  type TableEdit,
  type TableMatch,
  type TableMetadata,
  type TableName,
  type TableState,
  type TableSummary,
  type TemporalStorage,
  tableEditSchema,
  tableStateSchema,
  toRelationInfo,
} from "@novi/core";
import {
  type BuildingEngine,
  canBuildOn,
  holdsTimes,
  isLargeTable,
  keyMatch,
  mainTimeColumn,
} from "@novi/query";
import { and, asc, eq, getTableColumns, ilike, isNull, or, sql } from "drizzle-orm";
import { type AccessChecker, dataAllows, seesAllRows, unseenSource } from "../access/checker.ts";
import { tableAllows } from "../access/statements.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { canUpload } from "../access/uploads.ts";
import { queueReads } from "../content/reads.ts";
import { inIds, inTexts } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import {
  cursorSeal,
  holdsAny,
  judgedPart,
  type KeyPart,
  likeLiteral,
  readKeyed,
} from "../db/pages.ts";
import { dataSources, fields, tables } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import { describeField } from "./field.ts";
import { keyColumn, keyIssues, sourceDialect, sourceKeyTypes, storedKeys } from "./keys.ts";
import { humanize, inferSemanticType } from "./naming.ts";

/**
 * Metadata as people see it: the active tables of a source that their data
 * grants let them see (`view` or more), with all their fields. Visibility
 * of fields tidies the builder; it does not protect data, so every field of
 * a table one may see is listed.
 */

type TableRow = typeof tables.$inferSelect;
type FieldRow = typeof fields.$inferSelect;

/** The properties of a list of edits that this version knows, in their schema's order. */
function knownEdits<T extends string>(edited: readonly string[], known: readonly T[]): T[] {
  return known.filter((property) => edited.includes(property));
}

/** A field as administrators see it: with what they changed. */
function describeFieldForAdmin(row: FieldRow): Field {
  return { ...describeField(row), edited: knownEdits(row.edited, fieldEditSchema.options) };
}

/**
 * A table as `access` lets it be told. What is learnt from all its rows
 * (how many there are, and each field's profile of values) is told only to
 * someone who sees all its rows (`seesAllRows`): under a row policy,
 * neither, whatever the list or tool asking. One thing learnt from them is
 * told: that the table is large (`openingOf`). The one place a table's
 * metadata is given out from.
 */
function describeSummary(row: TableRow, access: TableAccess, forAdmin: boolean): TableSummary {
  const limited = !seesAllRows(access);
  return {
    id: row.id,
    datasourceId: row.datasourceId,
    schema: row.schema,
    name: row.name,
    displayName: row.displayName,
    description: row.description,
    kind: row.kind,
    visible: row.visible,
    active: row.active,
    rowEstimate: limited ? null : row.rowEstimate,
    partitionKey: row.partitionKey,
    sortKey: row.sortKey,
    mainTime: row.mainTime,
    access: { level: access.level, rowsLimited: limited },
    ...(forAdmin && row.uploadedBy ? { canManageUpload: true } : {}),
    ...(forAdmin ? { edited: knownEdits(row.edited, tableEditSchema.options) } : {}),
    ...(forAdmin && row.found.unread !== undefined ? { unread: true } : {}),
  };
}

/** How a new question on a table opens, as far as its person is told. */
export interface TableOpening {
  /**
   * The name of the main time column a question can use: null where the
   * table has none, or the one it had has gone, been hidden, or holds no
   * time any more, whatever an administrator chose.
   */
  mainTime: string | null;
  /** Whether it opens on a recent period of it (`TableMetadata.large`). */
  large: boolean;
}

/**
 * How a question on a table opens for someone with `access` to it: the one
 * rule, for their pages and for an agent of theirs. That a table is large
 * is told only where they can build a question on it (`canBuildOn`: the
 * grant, the data model, and what its data source's engine takes) and it
 * has a main time column to open on. The period in the sentence then says
 * it anyway, so someone under a row policy, who is not told how many rows
 * there are, is told this: a table many tenants share opens on a recent
 * period for each of them. Anywhere else it would tell them something of
 * the rows they may not see for nothing. `fieldRows` are the table's active
 * fields, or the one of them its main time names.
 */
function openingOf(
  row: TableRow,
  fieldRows: readonly FieldRow[],
  access: TableAccess,
  engine: BuildingEngine,
  settings: InstanceSettings,
): TableOpening {
  const table = { ...describeSummary(row, access, false), fields: fieldRows.map(describeField) };
  const mainTime = mainTimeColumn(toRelationInfo(table))?.name ?? null;
  const opens = canBuildOn(table, engine) && mainTime !== null;
  return { mainTime, large: opens && isLargeTable(row, settings) };
}

/** A table with its fields, as `access` lets it be told, and whether it is large (`openingOf`). */
function describeTable(
  row: TableRow,
  fieldRows: FieldRow[],
  access: TableAccess,
  checker: AccessChecker,
  secrets: Services["secrets"],
  engine: BuildingEngine,
  settings: InstanceSettings,
): TableMetadata {
  const summary = describeSummary(row, access, checker.isAdmin);
  const describe = checker.isAdmin ? describeFieldForAdmin : describeField;
  const fields = fieldRows
    .sort((a, b) => a.position - b.position)
    .map((field) => ({
      ...describe(field),
      ...(summary.access.rowsLimited ? { fingerprint: null } : {}),
    }));
  return {
    ...summary,
    ...(summary.unread ? { unreadReason: row.found.unread } : {}),
    fields,
    large: openingOf(row, fieldRows, access, engine, settings).large,
    accessKey: checker.tableAccessKey(secrets, row.id, access, fields),
  };
}

async function fieldsOf(executor: Executor, tableIds: string[]): Promise<Map<string, FieldRow[]>> {
  const byTable = new Map<string, FieldRow[]>();
  if (tableIds.length === 0) return byTable;
  const rows = await executor
    .select()
    .from(fields)
    .where(and(inIds(fields.tableId, tableIds), eq(fields.active, true)))
    .orderBy(asc(fields.position));
  for (const row of rows) {
    const list = byTable.get(row.tableId) ?? [];
    list.push(row);
    byTable.set(row.tableId, list);
  }
  return byTable;
}

/** The one answer for a table that does not exist and for one the subject may not see. */
const unseenTable = () => new NoviError("not-found", "There is no such table.");

/**
 * The id of a source's engine. Refuses a source that does not exist, or one
 * the subject has no data access to, alike (`unseenSource`): access is
 * decided before the source is looked for.
 */
async function requireSource(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  datasourceId: string,
): Promise<string> {
  if (!(await checker.hasAnyDataAccess(datasourceId))) throw unseenSource();
  const [source] = await services.db
    .select({ engine: dataSources.engine })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) throw unseenSource();
  return source.engine;
}

/** What the engine `id` takes; undefined for one this server does not have. */
const taking = (services: Pick<Services, "engines">, id: string): BuildingEngine =>
  services.engines.get(id)?.driver.capabilities;

/** The subject's access to a table, when they may see it. */
async function seenAccess(
  checker: AccessChecker,
  row: Pick<TableRow, "id" | "datasourceId" | "schema">,
): Promise<TableAccess | null> {
  const access = await checker.tableAccess(row.datasourceId, {
    tableId: row.id,
    schema: row.schema,
  });
  if (!dataAllows(access.level, "view")) return null;
  return access;
}

/** The condition that a table is active, and one the subject may see, or build a question on. */
const tableListed = async (checker: AccessChecker, buildable: boolean) =>
  and(
    eq(tables.active, true),
    buildable ? eq(tables.visible, true) : undefined,
    tableAllows(await checker.dataReach(buildable ? "query" : "view"), {
      id: sql`${tables.id}`,
      datasourceId: sql`${tables.datasourceId}`,
      schema: sql`${tables.schema}`,
    }),
  );

/** Whether a table of any of `sourceIds` is one the subject may build a question on, as `tableList` lists them. */
export function hasBuildableTable(
  services: Pick<Services, "db" | "secrets">,
  checker: AccessChecker,
  sourceIds: readonly string[],
): Promise<boolean> {
  const parts: KeyPart[] = [{ expr: sql`${tables.id}`, kind: "text", direction: "asc" }];
  return holdsAny<TableRow, true>({
    parts,
    sources: [
      async (cursor, limit) =>
        readKeyed<TableRow>(
          services.db,
          tables,
          getTableColumns(tables),
          parts,
          and(inIds(tables.datasourceId, [...sourceIds]), await tableListed(checker, true)),
          cursor,
          limit,
        ),
    ],
    judge: (rows) =>
      Promise.all(
        rows.map(async (row) =>
          (await seenAccess(checker, row))?.level === "query" ? true : null,
        ),
      ),
    seal: cursorSeal(services.secrets, checker.subject, "any-table"),
  });
}

/**
 * The active tables of a source the subject may see, without their fields,
 * a part at a time by schema and name: those they may not see are left out
 * in the statement, so a part reads what it gives. With `buildable`, so are
 * those hidden in the data model and those they may not build on: a
 * picker's part is never emptied after it is read.
 */
export const tableList = (
  services: Pick<Services, "db" | "secrets" | "engines">,
  checker: AccessChecker,
  datasourceId: string,
  input: TableListInput,
): Promise<{ tables: TableSummary[]; nextCursor: string | null }> =>
  onSteadyAccess(checker, () => tableListOnce(services, checker, datasourceId, input));

/** Which of a source's tables a list gives, and which part of them. */
interface TableListInput {
  q?: string | undefined;
  buildable?: "true" | undefined;
  checkKeys?: "true" | undefined;
  schema?: string | undefined;
  name?: string | undefined;
  ignoreCase?: "true" | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

async function tableListOnce(
  services: Pick<Services, "db" | "secrets" | "engines">,
  checker: AccessChecker,
  datasourceId: string,
  input: TableListInput,
): Promise<{ tables: TableSummary[]; nextCursor: string | null }> {
  const buildable = input.buildable === "true";
  await requireSource(services, checker, datasourceId);
  const parts: KeyPart[] = [
    { expr: sql`coalesce(${tables.schema}, '') collate "C"`, kind: "text", direction: "asc" },
    { expr: sql`${tables.name} collate "C"`, kind: "text", direction: "asc" },
    { expr: sql`${tables.id}`, kind: "text", direction: "asc" },
  ];
  const pattern = input.q === undefined ? undefined : `%${likeLiteral(input.q)}%`;
  // The C collation folds ASCII letters only, independently of the installation's locale.
  const matches = (column: typeof tables.name | typeof tables.schema, value: string | undefined) =>
    value === undefined
      ? undefined
      : input.ignoreCase
        ? sql`lower(${column} collate "C") = lower(${value}::text collate "C")`
        : eq(column, value);
  // Tables the person may not see (or, for a picker, not build on) are not read.
  const where = and(
    eq(tables.datasourceId, datasourceId),
    await tableListed(checker, buildable),
    matches(tables.schema, input.schema),
    matches(tables.name, input.name),
    pattern === undefined
      ? undefined
      : or(ilike(tables.name, pattern), ilike(tables.displayName, pattern)),
  );
  const user = checker.subject;
  let allowed: Promise<boolean> | undefined;
  const part = await judgedPart<TableRow, TableSummary>({
    parts,
    sources: [
      (cursor, limit) =>
        readKeyed<TableRow>(
          services.db,
          tables,
          getTableColumns(tables),
          parts,
          where,
          cursor,
          limit,
        ),
    ],
    cursor: input.cursor,
    limit: input.limit ?? 50,
    seal: cursorSeal(
      services.secrets,
      checker.subject,
      JSON.stringify([
        "tables",
        datasourceId,
        buildable,
        input.checkKeys,
        input.schema,
        input.name,
        input.ignoreCase,
        input.q,
      ]),
    ),
    judge: async (rows) => {
      return Promise.all(
        rows.map(async (row) => {
          const access = await seenAccess(checker, row);
          if (!access || (buildable && access.level !== "query")) return null;
          const shown = describeSummary(row, access, checker.isAdmin);
          if (row.uploadedBy && user.type === "user" && row.uploadedBy === user.userId) {
            allowed ??= canUpload(services.db, user);
            if (await allowed) shown.canManageUpload = true;
          }
          return shown;
        }),
      );
    },
  });
  if (input.checkKeys && part.items.length) {
    const issues = await keyIssues(
      services,
      checker,
      datasourceId,
      part.items.map((t) => t.id),
    );
    for (const table of part.items) table.keyIssues = issues.get(table.id);
  }
  return { tables: part.items, nextCursor: part.nextCursor };
}

/** How many characters of a name a search's order reads: a cursor holds the key, which has a size. */
const ORDERED_NAME = 200;

/**
 * The tables of any data source whose name or display name holds the
 * words, among those the subject may start a question on: shown in the
 * data model, on an engine that builds questions, and with `query`, which
 * the statement decides for every source at once. The name that is the
 * words comes first, then names that start with them, then the others,
 * each by display name. A substring has no index to use, so each part
 * reads the name of every table there is.
 */
export async function searchTables(
  services: Pick<Services, "db" | "secrets" | "engines">,
  checker: AccessChecker,
  input: { q: string; cursor?: string | undefined; limit?: number | undefined },
): Promise<{ tables: TableMatch[]; nextCursor: string | null }> {
  const { q } = input;
  const starts = `${likeLiteral(q)}%`;
  const parts: KeyPart[] = [
    {
      expr: sql`(case when lower(${tables.displayName}) = lower(${q}) or lower(${tables.name}) = lower(${q}) then 0 when ${tables.displayName} ilike ${starts} or ${tables.name} ilike ${starts} then 1 else 2 end)`,
      kind: "number",
      direction: "asc",
    },
    {
      expr: sql`lower(left(${tables.displayName}, ${sql.raw(String(ORDERED_NAME))})) collate "C"`,
      kind: "text",
      direction: "asc",
    },
    { expr: sql`${tables.id}`, kind: "text", direction: "asc" },
  ];
  const building = services.engines
    .list()
    .filter((engine) => engine.driver.capabilities.structured)
    .map((engine) => engine.driver.id);
  const where = and(
    await tableListed(checker, true),
    or(ilike(tables.displayName, `%${starts}`), ilike(tables.name, `%${starts}`)),
    sql`${tables.datasourceId} in (select ${dataSources.id} from ${dataSources} where ${inTexts(dataSources.engine, building)})`,
  );
  const part = await judgedPart<TableRow, TableRow>({
    parts,
    sources: [
      (cursor, limit) =>
        readKeyed<TableRow>(
          services.db,
          tables,
          getTableColumns(tables),
          parts,
          where,
          cursor,
          limit,
        ),
    ],
    cursor: input.cursor,
    limit: input.limit ?? 50,
    // The ranking reads the words, so a cursor goes on only under the words that gave it.
    seal: cursorSeal(services.secrets, checker.subject, JSON.stringify(["search-tables", q])),
    judge: (rows) =>
      Promise.all(
        rows.map(async (row) => ((await seenAccess(checker, row))?.level === "query" ? row : null)),
      ),
  });
  const named =
    part.items.length === 0
      ? []
      : await services.db
          .select({ id: dataSources.id, name: dataSources.name })
          .from(dataSources)
          .where(inIds(dataSources.id, [...new Set(part.items.map((row) => row.datasourceId))]));
  const sources = new Map(named.map((source) => [source.id, source.name] as const));
  return {
    tables: part.items.flatMap((row) => {
      // One removed since the tables were read has no tables to offer.
      const datasourceName = sources.get(row.datasourceId);
      if (datasourceName === undefined) return [];
      return {
        id: row.id,
        datasourceId: row.datasourceId,
        datasourceName,
        schema: row.schema,
        name: row.name,
        displayName: row.displayName,
        description: row.description,
      };
    }),
    nextCursor: part.nextCursor,
  };
}

/**
 * Tables of a source by id, without their fields, as `checker` lets them be
 * seen: those of `ids` that are there and that they may see, by schema and
 * name. Read through `executor`, so a caller reading in one snapshot has
 * them as of that moment.
 */
export async function tableSummaries(
  executor: Executor,
  checker: AccessChecker,
  datasourceId: string,
  ids: readonly string[],
): Promise<TableSummary[]> {
  if (ids.length === 0) return [];
  const rows = await executor
    .select()
    .from(tables)
    .where(
      and(eq(tables.datasourceId, datasourceId), eq(tables.active, true), inIds(tables.id, ids)),
    )
    .orderBy(asc(tables.schema), asc(tables.name));
  const out: TableSummary[] = [];
  for (const row of rows) {
    const access = await seenAccess(checker, row);
    if (!access) continue;
    out.push(describeSummary(row, access, checker.isAdmin));
  }
  return out;
}

/**
 * How a question on each of the tables `ids` opens for the subject
 * (`openingOf`), for a list that says so of tables without their fields:
 * only the field each one's main time names is read. A table that is not
 * there, or that they may not see, is left out.
 */
export async function tableOpenings(
  services: Pick<Services, "db" | "engines">,
  checker: AccessChecker,
  ids: readonly string[],
): Promise<ReadonlyMap<string, TableOpening>> {
  const openings = new Map<string, TableOpening>();
  if (ids.length === 0) return openings;
  const settings = await readInstanceSettings(services.db);
  const rows = await services.db
    .select({ table: tables, field: fields, engine: dataSources.engine })
    .from(tables)
    .innerJoin(dataSources, eq(dataSources.id, tables.datasourceId))
    .leftJoin(
      fields,
      and(eq(fields.tableId, tables.id), eq(fields.name, tables.mainTime), eq(fields.active, true)),
    )
    .where(and(inIds(tables.id, [...ids]), eq(tables.active, true)));
  for (const { table, field, engine } of rows) {
    const access = await seenAccess(checker, table);
    if (!access) continue;
    const named = field ? [field] : [];
    openings.set(table.id, openingOf(table, named, access, taking(services, engine), settings));
  }
  return openings;
}

/** Tables asked for by id, and by schema and name as questions name them. */
export interface TablesAsked {
  ids?: readonly string[] | undefined;
  names?: readonly TableName[] | undefined;
}

/**
 * Tables of a source with their fields, as the subject may see them: those
 * asked for that are active and visible to them, hidden in the data model
 * or not (a question may read one), in the order asked, ids first. One
 * that is not there and one they may not see are left out alike. A foreign
 * key to a table they may not see is left out, and so is a column that
 * cannot be read under the row policy they see the table through
 * (`Dialect.outsideStar`).
 */
export async function tablesWithFields(
  services: Pick<Services, "db" | "secrets" | "engines">,
  checker: AccessChecker,
  datasourceId: string,
  asked: TablesAsked,
): Promise<TableMetadata[]> {
  const engine = taking(services, await requireSource(services, checker, datasourceId));
  const ids = asked.ids ?? [];
  const names = asked.names ?? [];
  // Nothing asked reads nothing (an empty condition would read every table).
  if (ids.length === 0 && names.length === 0) return [];
  const rows = await services.db
    .select()
    .from(tables)
    .where(
      and(
        eq(tables.datasourceId, datasourceId),
        eq(tables.active, true),
        or(
          ids.length > 0 ? inIds(tables.id, [...ids]) : undefined,
          names.length > 0 ? namedIn(names) : undefined,
        ),
      ),
    );
  const visible: { row: TableRow; access: TableAccess }[] = [];
  for (const row of rows) {
    const access = await seenAccess(checker, row);
    if (access) visible.push({ row, access });
  }
  const byTable = await fieldsOf(
    services.db,
    visible.map((entry) => entry.row.id),
  );
  // A vanished column is as unavailable to a reader as a missing
  // table. An administrator still sees the reference to repair it.
  const seen = new Set<string>();
  if (!checker.isAdmin && [...byTable.values()].some((list) => list.some((f) => f.foreignKey))) {
    const ids = visible.map(({ row }) => row.id);
    for (const { field, target, column } of await storedKeys(services.db, datasourceId, { ids })) {
      if (!target || !column || !(await seenAccess(checker, { ...target, datasourceId }))) continue;
      const ref = describeField(field).foreignKey;
      if (ref) seen.add(JSON.stringify([ref.schema, ref.table, ref.column]));
    }
  }
  const limited = visible.filter(({ access }) => !seesAllRows(access));
  const outside =
    limited.length > 0
      ? (await sourceDialect(services, services.db, datasourceId))?.outsideStar
      : undefined;
  if (outside) {
    for (const entry of limited) {
      const { id, partitionKey } = entry.row;
      byTable.set(
        id,
        (byTable.get(id) ?? []).filter((field) => !outside(field.name)),
      );
      entry.row = { ...entry.row, partitionKey: partitionKey.filter((name) => !outside(name)) };
    }
  }
  const order = new Map<string, number>(ids.map((id, index) => [id, index]));
  names.forEach((name, index) => {
    const key = JSON.stringify([name.schema, name.name]);
    if (!order.has(key)) order.set(key, ids.length + index);
  });
  const settings = await readInstanceSettings(services.db);
  const place = (row: TableRow) =>
    order.get(row.id) ?? order.get(JSON.stringify([row.schema, row.name])) ?? 0;
  return visible
    .sort((a, b) => place(a.row) - place(b.row))
    .map(({ row, access }) =>
      shownTo(
        describeTable(
          row,
          byTable.get(row.id) ?? [],
          access,
          checker,
          services.secrets,
          engine,
          settings,
        ),
        checker.isAdmin ? undefined : seen,
      ),
    );
}

/**
 * A table is one of `names`, by schema and name exactly: a null schema
 * names a table of an engine without schemas, and no other. The names are
 * two bound arrays, whatever how many.
 */
function namedIn(names: readonly TableName[]) {
  const schemas = names.map((name) => name.schema);
  const tableNames = names.map((name) => name.name);
  return and(
    inTexts(tables.name, tableNames),
    sql`exists (select 1 from unnest(${sql.param(schemas)}::text[], ${sql.param(tableNames)}::text[]) as asked(schema, name) where asked.name = ${tables.name} and asked.schema is not distinct from ${tables.schema})`,
  );
}

/** One active table the subject may see, with its fields. */
export async function tableWithFields(
  services: Pick<Services, "db" | "secrets" | "engines">,
  checker: AccessChecker,
  tableId: string,
): Promise<TableMetadata> {
  const [row] = await services.db
    .select({ datasourceId: tables.datasourceId })
    .from(tables)
    .where(and(eq(tables.id, tableId), eq(tables.active, true)));
  // A table of a source the person may not use, or one they may not see, is refused as one that
  // does not exist.
  if (!row || !(await checker.hasAnyDataAccess(row.datasourceId))) throw unseenTable();
  const [table] = await tablesWithFields(services, checker, row.datasourceId, { ids: [tableId] });
  if (!table) throw unseenTable();
  if (table.fields.some((field) => field.foreignKey)) {
    const issues = await keyIssues(services, checker, row.datasourceId, [tableId]);
    table.keyIssues = issues.get(tableId);
  }
  return table;
}

/**
 * A table as a person may see it: a foreign key to a table they may not
 * see is left out, so it does not name that table. (What all its rows tell
 * is left out where their rows are limited, by `describeTable`.)
 */
function shownTo(table: TableMetadata, visible: ReadonlySet<string> | undefined): TableMetadata {
  if (!visible) return table;
  return {
    ...table,
    fields: table.fields.map((field) => {
      const reference = field.foreignKey;
      const hidden =
        reference !== null &&
        !visible.has(JSON.stringify([reference.schema, reference.table, reference.column]));
      return hidden ? { ...field, foreignKey: null } : field;
    }),
  };
}

/**
 * Holds a data source's row for the transaction, and says whether it is
 * there. Every change to a source's tables and fields takes it first and
 * reads what it changes after (the order is the source, then its tables,
 * then their fields), so a sync's page and an administrator's edits of the
 * same source wait for each other and none is written over: the rows of
 * tables and fields need no locks of their own. `FOR NO KEY UPDATE`, the
 * weakest that keeps two writers apart: a run recording an execution on
 * the source (an insert that refers to its row) does not wait for it.
 */
export async function holdSource(executor: Executor, datasourceId: string): Promise<boolean> {
  const held = await executor
    .select({ id: dataSources.id })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId))
    .for("no key update");
  return held.length > 0;
}

/**
 * Holds a source's row as `holdSource` does, if `round` is still its round
 * (`dataSources.syncRound`). A pass of a sync asks this first in each of its
 * transactions, and a profile before it writes what it read: false means
 * the round is over (another began, the connection or the schemas changed,
 * or the source is gone), and nothing may be written. Held until the
 * transaction ends, so no change of the round, and no edit of the source's
 * tables or fields, comes between the check and the writes.
 */
export async function holdRound(
  executor: Executor,
  datasourceId: string,
  round: number,
): Promise<boolean> {
  const held = await executor
    .select({ id: dataSources.id })
    .from(dataSources)
    .where(and(eq(dataSources.id, datasourceId), eq(dataSources.syncRound, round)))
    .for("no key update");
  return held.length > 0;
}

/**
 * Raises a source's metadata generation: what its tables and fields are
 * has changed. What questions read through its keys may have changed too,
 * and until that is worked out again a list hides those questions from
 * everyone but their own person, so the working out (`content/reads.ts`,
 * `queueReads`) is queued here, in the same transaction: no caller can
 * raise the generation and leave it to the schedule.
 */
export async function advanceMetadataGeneration(
  services: Pick<Services, "jobs">,
  executor: Executor,
  datasourceId: string,
): Promise<void> {
  await executor
    .update(dataSources)
    .set({ metadataGeneration: sql`${dataSources.metadataGeneration} + 1` })
    .where(eq(dataSources.id, datasourceId));
  await queueReads(services, executor, datasourceId);
}

/**
 * The list of edits after a change: what was changed joins it, and what was
 * put back leaves it. A property cannot be both.
 */
function nextEdits(
  current: readonly string[],
  changed: readonly string[],
  reset: readonly string[],
) {
  const both = changed.filter((property) => reset.includes(property));
  if (both.length > 0) {
    throw new NoviError(
      "invalid-request",
      "A property cannot be changed and put back to what sync found at once.",
      { details: { field: both[0] ?? null } },
    );
  }
  return [...new Set([...current, ...changed])].filter((property) => !reset.includes(property));
}

/**
 * What sync would have written for a table's properties: the humanized
 * name, the database's comment, and shown.
 */
function syncedTable(row: TableRow, reset: readonly TableEdit[]) {
  return {
    ...(reset.includes("displayName") ? { displayName: humanize(row.name) } : {}),
    ...(reset.includes("description") ? { description: row.found.description ?? null } : {}),
    ...(reset.includes("visible") ? { visible: true } : {}),
    // One last synced before Novi kept it has none until the next sync sets it.
    ...(reset.includes("mainTime") ? { mainTime: row.found.mainTime ?? null } : {}),
  };
}

/** A table's main time column is one of its fields that hold times: any other would open nothing. */
async function requireTimeField(tx: Executor, table: TableRow, name: string): Promise<void> {
  const [field] = await tx
    .select()
    .from(fields)
    .where(and(eq(fields.tableId, table.id), eq(fields.name, name), eq(fields.active, true)));
  if (!field) {
    throw new NoviError(
      "invalid-request",
      `${table.displayName} has no field ${name}. Choose a field that holds dates or times.`,
    );
  }
  if (!holdsTimes(describeField(field))) {
    throw new NoviError(
      "invalid-request",
      `${field.displayName} does not hold dates or times. Choose a field that does, or say how this one stores times first.`,
    );
  }
}

/** An administrator's changes to how a table is presented, which sync then leaves alone. */
export async function updateTable(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  input: {
    expected: TableState;
    displayName?: string;
    description?: string | null;
    visible?: boolean;
    mainTime?: string | null;
    reset?: TableEdit[];
  },
): Promise<TableMetadata> {
  const { expected, reset = [], ...changes } = input;
  const changed = Object.keys(changes);
  // Read under the source's lock, so neither a sync nor another edit committed meanwhile is undone.
  const { row, engine } = await transaction(services.db, async (tx) => {
    const [owner] = await tx
      .select({ datasourceId: tables.datasourceId, engine: dataSources.engine })
      .from(tables)
      .innerJoin(dataSources, eq(dataSources.id, tables.datasourceId))
      .where(eq(tables.id, id));
    if (!owner || !(await holdSource(tx, owner.datasourceId))) {
      throw unseenTable();
    }
    const [current] = await tx.select().from(tables).where(eq(tables.id, id));
    if (!current) throw unseenTable();
    const state = tableStateSchema.parse({
      ...current,
      edited: knownEdits(current.edited, tableEditSchema.options),
    });
    if (!sameTableState(expected, state)) {
      throw new NoviError(
        "conflict",
        "This table changed. Check the saved values before saving again.",
        { details: { current: jsonSchema.parse(state) } },
      );
    }
    if (current.uploadedBy && (changes.displayName !== undefined || reset.includes("displayName")))
      throw new NoviError("invalid-request", "Rename this uploaded table from Browse data.");
    if (typeof changes.mainTime === "string") await requireTimeField(tx, current, changes.mainTime);
    const edited = nextEdits(current.edited, changed, reset);
    const [updated] = await tx
      .update(tables)
      .set({
        ...changes,
        ...syncedTable(current, reset),
        edited,
        updatedAt: services.clock.now(),
      })
      .where(eq(tables.id, id))
      .returning();
    await advanceMetadataGeneration(services, tx, current.datasourceId);
    await audit(services, tx, actor, {
      action: "table.update",
      entityType: "table",
      entityId: id,
      details: { changed, reset },
    });
    return { row: updated!, engine: owner.engine };
  });
  const access = await checker.tableAccess(row.datasourceId, {
    tableId: row.id,
    schema: row.schema,
  });
  const byTable = await fieldsOf(services.db, [row.id]);
  const settings = await readInstanceSettings(services.db);
  return describeTable(
    row,
    byTable.get(row.id) ?? [],
    access,
    checker,
    services.secrets,
    taking(services, engine),
    settings,
  );
}

/**
 * What sync would have written for a field's properties: the humanized
 * name, the database's comment, storage, and key as the last sync read
 * them, the semantic type inferred from the name, type, and the database's
 * keys, shown everywhere, and no display.
 *
 * A field last synced before Novi kept what sync read has no record of
 * the database's storage or key: its storage stays as it is and an
 * administrator's key goes, and the next sync, no longer held back by the
 * edit, sets both from the database.
 */
function syncedField(row: FieldRow, reset: readonly FieldEdit[]) {
  const found = row.found;
  const declared =
    found.foreignKey !== undefined
      ? found.foreignKey
      : row.foreignKey?.declaredBy === "database"
        ? row.foreignKey
        : null;
  const baseType = baseTypeSchema.safeParse(row.baseType);
  return {
    ...(reset.includes("displayName") ? { displayName: humanize(row.name) } : {}),
    ...(reset.includes("description") ? { description: found.description ?? null } : {}),
    ...(reset.includes("visibility") ? { visibility: "visible" as const } : {}),
    ...(reset.includes("display") ? { display: null } : {}),
    ...(reset.includes("temporalStorage") && found.temporalStorage !== undefined
      ? { temporalStorage: found.temporalStorage }
      : {}),
    ...(reset.includes("foreignKey")
      ? {
          foreignKey:
            declared === null
              ? null
              : {
                  schema: declared.schema,
                  table: declared.table,
                  column: declared.column,
                  declaredBy: "database" as const,
                  ...(declared.enforced === undefined ? {} : { enforced: declared.enforced }),
                },
        }
      : {}),
    ...(reset.includes("semanticType")
      ? {
          semanticType: inferSemanticType({
            name: row.name,
            baseType: baseType.success ? baseType.data : "unknown",
            primaryKey: row.primaryKey,
            foreignKey: declared !== null,
          }),
        }
      : {}),
  };
}

/**
 * A key is saved only where a question could follow it: to a column the
 * data source has, holding values `=` could compare with this one's. The
 * resolver refuses to follow any other, so saving one would offer nothing.
 */
async function requireKeyTarget(
  tx: Executor,
  datasourceId: string,
  field: typeof fields.$inferSelect,
  key: FieldRef,
  services: Services,
) {
  const [target] = await tx
    .select({
      table: tables.displayName,
      column: fields.displayName,
      baseType: fields.baseType,
      databaseType: fields.databaseType,
    })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(
      and(
        eq(tables.datasourceId, datasourceId),
        key.schema === null ? isNull(tables.schema) : eq(tables.schema, key.schema),
        eq(tables.name, key.table),
        eq(fields.name, key.column),
        eq(tables.active, true),
        eq(fields.active, true),
      ),
    );
  if (!target) {
    throw new NoviError(
      "invalid-request",
      `${field.displayName} cannot refer to ${key.table} → ${key.column}. Choose a column this data source has.`,
    );
  }
  const types = await sourceKeyTypes(services, tx, datasourceId);
  if (!keyMatch(keyColumn(field), keyColumn(target), types)) {
    throw new NoviError(
      "invalid-request",
      `${field.displayName} cannot refer to ${target.table} · ${target.column}. Their stored values cannot be matched exactly. Choose another column.`,
    );
  }
}

/** An administrator's changes to what Novi says about a field, which sync then leaves alone. */
export async function updateField(
  services: Services,
  actor: Actor,
  id: string,
  input: {
    displayName?: string;
    description?: string | null;
    expected: FieldState;
    semanticType?: string | null;
    visibility?: FieldVisibility;
    display?: FieldDisplay | null;
    temporalStorage?: TemporalStorage | null;
    foreignKey?: FieldRef | null;
    reset?: FieldEdit[];
  },
): Promise<Field> {
  const { expected, reset = [], ...changes } = input;
  const { foreignKey, ...rest } = changes;
  const changed = Object.keys(changes);
  // Read under the source's lock, so neither a sync nor another edit committed meanwhile is undone.
  const row = await transaction(services.db, async (tx) => {
    const [owner] = await tx
      .select({ datasourceId: tables.datasourceId })
      .from(fields)
      .innerJoin(tables, eq(tables.id, fields.tableId))
      .where(eq(fields.id, id));
    if (!owner || !(await holdSource(tx, owner.datasourceId))) {
      throw new NoviError("not-found", "There is no such field.");
    }
    const [current] = await tx.select().from(fields).where(eq(fields.id, id));
    if (!current?.active) throw new NoviError("not-found", "There is no such field.");
    const state = fieldStateSchema.parse(describeFieldForAdmin(current));
    if (!sameFieldState(expected, state))
      throw new NoviError(
        "conflict",
        "This field changed. Check the saved values before saving again.",
        { details: { current: jsonSchema.parse(state) } },
      );
    if (foreignKey) await requireKeyTarget(tx, owner.datasourceId, current, foreignKey, services);
    const edited = nextEdits(current.edited, changed, reset);
    const [updated] = await tx
      .update(fields)
      .set({
        ...syncedField(current, reset),
        ...rest,
        ...(foreignKey !== undefined
          ? {
              foreignKey:
                foreignKey === null ? null : { ...foreignKey, declaredBy: "admin" as const },
            }
          : {}),
        edited,
        updatedAt: services.clock.now(),
      })
      .where(eq(fields.id, id))
      .returning();
    await advanceMetadataGeneration(services, tx, owner.datasourceId);
    await audit(services, tx, actor, {
      action: "field.update",
      entityType: "field",
      entityId: id,
      details: { changed, reset },
    });
    return updated!;
  });
  return describeFieldForAdmin(row);
}
