import {
  type DatasourceSummary,
  datasourceRoutes,
  type Field,
  type FieldOrigin,
  type MetadataProvider,
  metadataFrom,
  metadataRoutes,
  type Query,
  type QueryColumn,
  questionRoutes,
  type StructuredQuery,
  type TableMetadata,
  toRelationInfo,
} from "@novi/core";
import { type EditContext, requiredMetadata, tablesToRead } from "@novi/query";
import { type QueryClient, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import {
  addressId,
  addressOf,
  apiKey,
  apiQuery,
  fetchTables,
  type TableAddress,
  tableKey,
  tablesKey,
  useTables,
} from "../../api/index.ts";

/**
 * What the query library needs to know about a question's data, from the
 * metadata API (which lists only what the person may see), and what the
 * page needs beside it: each field's id (for its values), each table's
 * access, and the data source's.
 */
export interface QuestionMetadata {
  provider: MetadataProvider;
  datasource: DatasourceSummary | undefined;
  tables: readonly TableMetadata[];
  /** The field a column's values come from, by where it is. */
  field(origin: Pick<FieldOrigin, "schema" | "table" | "column">): Field | undefined;
  table(ref: { schema: string | null; table: string }): TableMetadata | undefined;
  /**
   * The functions the data source's engine can run, as its description
   * says; undefined when it does not say. What the builder offers and
   * accepts, and what it checks a question against.
   */
  supports: ReadonlySet<string> | undefined;
  /**
   * Whether the person may build on the query's data: `query` on every
   * table it reads, as the API says. Someone with `view` alone sees saved
   * answers and nothing to edit.
   */
  canQuery(query: StructuredQuery): boolean;
}

const nameKey = (schema: string | null, table: string) => `${schema ?? ""}\u0000${table}`;

/** Builds the page's metadata from the API's answers. */
export function questionMetadata(
  datasource: DatasourceSummary | undefined,
  tables: readonly TableMetadata[],
  questions: Readonly<Record<string, { name: string; columns: QueryColumn[] }>>,
): QuestionMetadata {
  const provider = metadataFrom(tables.map(toRelationInfo), questions);
  const byTable = new Map(tables.map((table) => [nameKey(table.schema, table.name), table]));
  const fields = new Map<string, Field>();
  for (const table of tables) {
    for (const field of table.fields) {
      fields.set(`${nameKey(table.schema, table.name)}\u0000${field.name}`, field);
    }
  }
  const table = (ref: { schema: string | null; table: string }) =>
    byTable.get(nameKey(ref.schema, ref.table));
  return {
    provider,
    datasource,
    tables,
    table,
    supports: datasource?.functions ? new Set(datasource.functions) : undefined,
    field: (origin) => fields.get(`${nameKey(origin.schema, origin.table)}\u0000${origin.column}`),
    canQuery(query) {
      if (datasource !== undefined && !datasource.access.canQuery) return false;
      const reads = requiredMetadata(query, provider);
      return (
        reads.questions.every((id) => questions[id] !== undefined) &&
        reads.tables.every((ref) => table(ref)?.access.level === "query")
      );
    },
  };
}

/** How often the list is read again while a source's tables are being read, in milliseconds. */
const READING_POLL_MS = 3000;

/** Whether a source's tables are being read now: its sync is waiting or running. */
const beingRead = (source: DatasourceSummary) =>
  source.sync.status === "pending" || source.sync.status === "running";

/**
 * The data sources the person may use. While one's tables are being read,
 * the list is read again until they are; and when a source's tables were
 * read since the page last looked, its tables are read again, so a list of
 * data open meanwhile shows them when they arrive.
 */
export function useDatasources() {
  const queryClient = useQueryClient();
  const list = useQuery({
    ...apiQuery(datasourceRoutes.list),
    refetchInterval: (query) =>
      query.state.data?.datasources.some(beingRead) ? READING_POLL_MS : false,
  });
  const synced = useRef(new Map<string, string | null>());
  useEffect(() => {
    for (const source of list.data?.datasources ?? []) {
      const before = synced.current.get(source.id);
      const now = source.sync.lastSyncedAt;
      synced.current.set(source.id, now);
      if (before !== undefined && before !== now) endSourceTables(queryClient, source.id);
    }
  }, [list.data, queryClient]);
  return list;
}

/**
 * Marks what the page holds of a source's tables stale, after a sync: its
 * lists of tables and each table's entry. Other sources' are left.
 */
export function endSourceTables(queryClient: QueryClient, datasourceId: string): void {
  void queryClient.invalidateQueries({ queryKey: tablesKey(datasourceId) });
  void queryClient.invalidateQueries({
    queryKey: [...apiKey(metadataRoutes.tableList), { id: datasourceId }],
  });
}

/** Saved questions read as sources: a question's name and the columns it returns, by id. */
type SourceQuestions = MetadataProvider["question"];

/** What a question's editor reads, as far as the page's cache holds it now. */
export interface TablePlan {
  /** The tables named and held, which the person may see. */
  held: TableMetadata[];
  /** Every table named: held, known not to be there, or still to read. */
  named: TableAddress[];
  /** The tables named that the cache holds no answer for. */
  missing: TableAddress[];
}

/** How many rounds a plan follows at most: `tablesToRead` needs five (a `via` path of four keys). */
const ROUNDS = 8;

/**
 * The tables `tablesToRead` names for `query`, round after round, as far
 * as the page's cache answers them (or, where it holds no entry, `shown`:
 * the tables the page shows now): a round whose tables are all still to
 * read ends the plan, since the next depends on them.
 */
export function planTables(
  queryClient: QueryClient,
  query: Query,
  questions: SourceQuestions,
  shown: readonly TableMetadata[] = [],
): TablePlan {
  const onScreen = new Map(shown.map((table) => [addressId(addressOf(table)), table]));
  const held = new Map<string, TableMetadata>();
  const named = new Map<string, TableAddress>();
  const missing = new Map<string, TableAddress>();
  const at = (ref: { schema: string | null; table: string }): TableAddress => ({
    datasourceId: query.datasourceId,
    schema: ref.schema,
    table: ref.table,
  });
  for (let round = 0; round < ROUNDS; round++) {
    const tables = metadataFrom([...held.values()].map(toRelationInfo));
    const provider: MetadataProvider = { table: tables.table, question: questions };
    const next = tablesToRead(query, provider, (ref) => named.has(addressId(at(ref))));
    let answered = false;
    for (const ref of next) {
      const address = at(ref);
      const id = addressId(address);
      named.set(id, address);
      // A null held is an answer (the table is not there for the person), newer than the screen.
      const cached = queryClient.getQueryData<TableMetadata | null>(tableKey(address));
      const entry = cached === undefined ? onScreen.get(id) : cached;
      if (entry === undefined) {
        missing.set(id, address);
        continue;
      }
      answered = true;
      if (entry !== null) held.set(id, entry);
    }
    if (!answered) break;
  }
  return { held: [...held.values()], named: [...named.values()], missing: [...missing.values()] };
}

/**
 * Reads, round after round, the tables a question's editor would read for
 * `query`, until the page's cache answers every one. Ending `signal` stops
 * it and disowns what was on its way.
 */
export async function readQuestionTables(
  queryClient: QueryClient,
  query: Query,
  questions: SourceQuestions,
  signal?: AbortSignal,
  shown: readonly TableMetadata[] = [],
): Promise<TablePlan> {
  for (let round = 0; round < ROUNDS; round++) {
    const plan = planTables(queryClient, query, questions, shown);
    if (plan.missing.length === 0) return plan;
    await fetchTables(queryClient, plan.missing, signal);
  }
  return planTables(queryClient, query, questions, shown);
}

/**
 * `context` knowing `tables` too, as each says the person may use it: for
 * an edit made once the tables of the question it makes are read.
 */
export function withTables(context: EditContext, tables: readonly TableMetadata[]): EditContext {
  if (tables.length === 0) return context;
  const held = metadataFrom(tables.map(toRelationInfo));
  const before = context.metadata;
  return {
    ...context,
    metadata: {
      table: (ref) => held.table(ref) ?? before.table(ref),
      question: (id) => before.question(id),
    },
  };
}

/**
 * `context` knowing, beside its own, the saved questions the page has read:
 * a question just chosen as the data, or to join, is known to the edit that
 * reads it and to the plan of the tables that question would read.
 */
export function withReadQuestions(queryClient: QueryClient, context: EditContext): EditContext {
  const before = context.metadata;
  return {
    ...context,
    metadata: {
      table: (ref) => before.table(ref),
      question: (id) => {
        const known = before.question(id);
        if (known) return known;
        const read = queryClient.getQueryData(
          apiQuery(questionRoutes.get, { params: { id } }).queryKey,
        );
        return read ? { name: read.name, columns: read.resultColumns } : undefined;
      },
    },
  };
}

/**
 * The metadata of a query's data source, of the tables its editor reads
 * (`tablesToRead`, read in rounds through the page's cache), and of the
 * saved questions it reads; undefined until every one is answered, so the
 * editor never shows columns that are still arriving. `error` is the first
 * failure; a table the person may not see is absent, not a failure.
 */
export function useQuestionMetadata(query: StructuredQuery | null): {
  metadata: QuestionMetadata | undefined;
  error: unknown;
  retry: () => void;
} {
  const queryClient = useQueryClient();
  const datasourceId = query?.datasourceId ?? null;
  const datasources = useDatasources();
  const questionIds = useMemo(
    () => (query ? [...new Set(requiredMetadata(query).questions)].sort() : []),
    [query],
  );
  const questions = useQueries({
    queries: questionIds.map((id) => apiQuery(questionRoutes.get, { params: { id } })),
  });
  const questionData = questions.map((entry) => entry.data);
  const questionsReady = questions.every((entry) => entry.data !== undefined || entry.isError);
  const questionsKey = questionData.map((entry) => entry?.id ?? "").join(",");
  const sources = useMemo(() => {
    const found: Record<string, { name: string; columns: QueryColumn[] }> = {};
    for (const question of questionData) {
      if (question) found[question.id] = { name: question.name, columns: question.resultColumns };
    }
    return found;
  }, [questionsKey]);

  // Planned from what the cache holds at each render; the entries it names are watched, so
  // each answer plans again and the next round is asked for.
  const plan =
    query && questionsReady ? planTables(queryClient, query, (id) => sources[id]) : undefined;
  const entries = useTables(plan?.named ?? []);
  // Tables read in one request share a time: what is planned is part of the key too.
  const entriesKey = `${(plan?.named ?? []).map(addressId).join("|")};${entries
    .map((entry) => entry.dataUpdatedAt)
    .join(",")}`;
  const complete = plan !== undefined && plan.missing.length === 0;

  const metadata = useMemo(() => {
    if (!complete || !plan || !datasources.data) return undefined;
    const datasource = datasources.data.datasources.find((entry) => entry.id === datasourceId);
    return questionMetadata(datasource, plan.held, sources);
  }, [complete, entriesKey, datasources.data, datasourceId, sources]);

  const failed = entries.find((entry) => entry.isError && entry.data === undefined);
  const error = failed?.error ?? datasources.error ?? null;
  return {
    metadata,
    error,
    retry: () => {
      for (const entry of entries) if (entry.isError) void entry.refetch();
      void datasources.refetch();
    },
  };
}
