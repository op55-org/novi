import {
  type DatasourceSummary,
  datasourceRoutes,
  type Field,
  type FieldOrigin,
  type MetadataProvider,
  metadataFrom,
  type Query,
  type Question,
  type QuestionInfo,
  type StructuredQuery,
  type TableMetadata,
  toRelationInfo,
} from "@novi/core";
import {
  builtinFunctions,
  combinedQuestions,
  type EditContext,
  type FunctionRegistry,
  type FunctionSupport,
  functionSupport,
  requiredMetadata,
  type SourceTableRef,
  tablesToRead,
} from "@novi/query";
import { type QueryClient, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  addressId,
  addressOf,
  allUnread,
  apiQuery,
  endSourceTables,
  failedReads,
  fetchTables,
  questionQuery,
  type ReadAgain,
  type TableAddress,
  tableKey,
  useTables,
} from "../../api/index.ts";
import { useFunctions } from "../../functions.tsx";

/**
 * What the query library needs to know about a question's data, from the
 * metadata API (which lists only what the person may see), and what the
 * page needs beside it: each field's id (for its values), each table's
 * access, and the data source's. Other data sources the person may use
 * are known by name, with the tables of theirs the question reads.
 */
export interface QuestionMetadata {
  provider: MetadataProvider;
  datasource: DatasourceSummary | undefined;
  /** The tables held, of the question's data source and of others it joins. */
  tables: readonly TableMetadata[];
  /** The field a column's values come from, by where it is: of its data source, when it names one. */
  field(
    origin: Pick<FieldOrigin, "schema" | "table" | "column" | "datasourceId">,
  ): Field | undefined;
  /** A table of the question's data source. */
  table(ref: { schema: string | null; table: string }): TableMetadata | undefined;
  /** The functions questions may call: what every call of the query library about it is given. */
  functions: FunctionRegistry;
  /**
   * What the query library offers, accepts, and checks the question's
   * calls by: `functions`, and those of them its data source's engine can
   * run, and the one that combines data sources, and of which types, as
   * the source's description says; one it does not say is undefined.
   */
  calls: {
    functions: FunctionRegistry;
    supports: FunctionSupport | undefined;
    combines: FunctionSupport | undefined;
  };
  /**
   * Whether the person may build on the query's data: `query` on every
   * table it reads, as the API says. Someone with `view` alone sees saved
   * answers and nothing to edit.
   */
  canQuery(query: StructuredQuery): boolean;
}

const nameKey = (schema: string | null, table: string) => `${schema ?? ""}\u0000${table}`;

/** A table's key among the tables of every data source. */
const sourceKey = (datasourceId: string, schema: string | null, table: string) =>
  `${datasourceId}\u0000${nameKey(schema, table)}`;

/** Another data source, as the query library knows it: its name, and its tables held. */
type OtherSources = Record<string, { name: string; tables: ReturnType<typeof toRelationInfo>[] }>;

/**
 * The data sources `listed` other than `own`, each by its name, with the
 * tables of it among `tables`: what a question that joins one resolves
 * against. A data source not listed is not known, and a join of it does
 * not resolve, as one the person may not use.
 */
function otherSources(
  own: string | undefined,
  tables: readonly TableMetadata[],
  listed: readonly { id: string; name: string }[],
): OtherSources {
  const others: OtherSources = {};
  for (const source of listed) {
    if (source.id !== own) others[source.id] = { name: source.name, tables: [] };
  }
  for (const table of tables) {
    if (table.datasourceId !== own) others[table.datasourceId]?.tables.push(toRelationInfo(table));
  }
  return others;
}

/**
 * Builds the page's metadata from the API's answers: `tables` of the
 * question's data source and of others (each says its own), the saved
 * questions it reads (each saying its data source), `listed`, the data
 * sources the person may use, which name the others, and the functions the
 * app knows (`useFunctions`).
 */
export function questionMetadata(
  datasource: DatasourceSummary | undefined,
  tables: readonly TableMetadata[],
  questions: Readonly<Record<string, QuestionInfo>>,
  listed: readonly { id: string; name: string }[] = [],
  functions: FunctionRegistry = builtinFunctions(),
): QuestionMetadata {
  const own = datasource?.id;
  // Without its data source, every table is taken for the question's own, as it reads them.
  const isOwn = (table: TableMetadata) => own === undefined || table.datasourceId === own;
  const ownTables = tables.filter(isOwn);
  const provider = metadataFrom(
    ownTables.map(toRelationInfo),
    questions,
    otherSources(
      own,
      tables.filter((table) => !isOwn(table)),
      listed,
    ),
  );
  provider.keyTypes = datasource?.keyTypes;
  const byTable = new Map(ownTables.map((table) => [nameKey(table.schema, table.name), table]));
  const anywhere = new Map(
    tables.map((table) => [sourceKey(table.datasourceId, table.schema, table.name), table]),
  );
  const fields = new Map<string, Field>();
  for (const table of tables) {
    for (const field of table.fields) {
      const at = isOwn(table) ? "" : table.datasourceId;
      fields.set(`${at}\u0000${nameKey(table.schema, table.name)}\u0000${field.name}`, field);
    }
  }
  const table = (ref: { schema: string | null; table: string }) =>
    byTable.get(nameKey(ref.schema, ref.table));
  return {
    provider,
    datasource,
    tables,
    table,
    functions,
    calls: {
      functions,
      supports: datasource?.functions
        ? functionSupport(datasource.functions, datasource.functionsWithheld)
        : undefined,
      combines: datasource?.combines
        ? functionSupport(datasource.combines, datasource.combinesWithheld)
        : undefined,
    },
    field: (origin) => {
      // A field names its data source only where it is not the question's own.
      const at =
        origin.datasourceId === undefined || origin.datasourceId === own ? "" : origin.datasourceId;
      return fields.get(`${at}\u0000${nameKey(origin.schema, origin.table)}\u0000${origin.column}`);
    },
    canQuery(query) {
      if (datasource !== undefined && !datasource.access.canQuery) return false;
      const reads = requiredMetadata(query, provider);
      return (
        reads.questions.every((id) => questions[id] !== undefined) &&
        reads.tables.every((ref) => table(ref)?.access.level === "query") &&
        reads.sources.every(({ datasourceId, tables: theirs }) =>
          theirs.every(
            (ref) =>
              anywhere.get(sourceKey(datasourceId, ref.schema, ref.table))?.access.level ===
              "query",
          ),
        )
      );
    },
  };
}

/** How often the list is read again while a source's tables are being read, in milliseconds. */
export const READING_POLL_MS = 3000;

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
      if (before !== undefined && before !== now) void endSourceTables(queryClient, source.id);
    }
  }, [list.data, queryClient]);
  return list;
}

/** Saved questions read as sources: a question's name and the columns it returns, by id. */
type SourceQuestions = MetadataProvider["question"];

/** What a question's editor reads, as far as the page's cache holds it now. */
export interface TablePlan {
  /** Tables the answer reads, excluding those offered only for a possible join. */
  reads: TableAddress[];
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
  let reads: TableAddress[] = [];
  const at = (ref: SourceTableRef): TableAddress => ({
    datasourceId: ref.datasourceId ?? query.datasourceId,
    schema: ref.schema,
    table: ref.table,
  });
  for (let round = 0; round < ROUNDS; round++) {
    const own = [...held.values()].filter((table) => table.datasourceId === query.datasourceId);
    const others = otherSources(
      query.datasourceId,
      [...held.values()].filter((table) => table.datasourceId !== query.datasourceId),
      [...new Set([...held.values()].map((table) => table.datasourceId))].map((id) => ({
        id,
        name: "",
      })),
    );
    const tables = metadataFrom(own.map(toRelationInfo), {}, others);
    const provider: MetadataProvider = {
      table: tables.table,
      question: questions,
      source: tables.source,
    };
    const required = requiredMetadata(query, provider);
    reads = [
      ...required.tables.map(at),
      ...required.sources.flatMap(({ datasourceId, tables }) =>
        tables.map((ref) => at({ ...ref, datasourceId })),
      ),
    ];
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
  return {
    reads,
    held: [...held.values()],
    named: [...named.values()],
    missing: [...missing.values()],
  };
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
 * an edit made once the tables of the question it makes are read. Those
 * of another data source than `datasourceId`, the question's, are known
 * as that data source's, where `context` knows it.
 */
export function withTables(
  context: EditContext,
  tables: readonly TableMetadata[],
  datasourceId: string,
): EditContext {
  if (tables.length === 0) return context;
  const held = metadataFrom(
    tables.filter((table) => table.datasourceId === datasourceId).map(toRelationInfo),
  );
  const elsewhere = new Map<string, MetadataProvider["table"]>();
  for (const id of new Set(tables.map((table) => table.datasourceId))) {
    if (id === datasourceId) continue;
    elsewhere.set(
      id,
      metadataFrom(tables.filter((table) => table.datasourceId === id).map(toRelationInfo)).table,
    );
  }
  const before = context.metadata;
  return {
    ...context,
    metadata: {
      keyTypes: before.keyTypes,
      table: (ref) => held.table(ref) ?? before.table(ref),
      question: (id) => before.question(id),
      source: (id) => {
        const known = before.source?.(id);
        const read = elsewhere.get(id);
        if (!known || !read) return known;
        return { name: known.name, table: (ref) => read(ref) ?? known.table(ref) };
      },
    },
  };
}

/**
 * `context` knowing, beside its own, the saved questions the page has read:
 * a question just chosen as the data, or to join, is known to the edit that
 * reads it and to the plan of the tables that question would read. Whether
 * it reads several data sources is told by the questions it is built on,
 * so those are read before it is chosen (`fetchQuestions`).
 */
export function withReadQuestions(queryClient: QueryClient, context: EditContext): EditContext {
  const before = context.metadata;
  const read = (id: string) => {
    const state = queryClient.getQueryState(questionQuery(queryClient, id).queryKey);
    return state?.status === "success" ? state.data : undefined;
  };
  return {
    ...context,
    metadata: {
      keyTypes: before.keyTypes,
      table: (ref) => before.table(ref),
      question: (id) =>
        before.question(id) ??
        questionInfos(inputsOf(queryClient, [id]).flatMap((each) => read(each) ?? []))[id],
      source: (id) => before.source?.(id),
    },
  };
}

/**
 * What the query library knows of saved questions the page has read, by
 * id: the data source of each too, what it asks, and whether it reads
 * several (`combinedQuestions`), which is told by the questions it is built on: so
 * `questions` holds those as well, at any depth.
 */
export function questionInfos(
  questions: readonly Pick<Question, "id" | "name" | "resultColumns" | "datasourceId" | "query">[],
): Record<string, QuestionInfo> {
  const combined = combinedQuestions(
    new Map(questions.map((question) => [question.id, question.query])),
  );
  return Object.fromEntries(
    questions.map((question) => [
      question.id,
      {
        name: question.name,
        columns: question.resultColumns,
        datasourceId: question.datasourceId,
        combined: combined.has(question.id),
        query: question.query,
        remembered: true,
      },
    ]),
  );
}

/**
 * Reads the saved questions `ids` and every one they are built on, each
 * once, through the page's cache. Rejects when one cannot be had.
 */
export async function fetchQuestions(
  queryClient: QueryClient,
  ids: readonly string[],
): Promise<Question[]> {
  const asked = new Set(ids);
  const found: Question[] = [];
  let next = [...asked];
  while (next.length > 0) {
    const read = await Promise.all(
      next.map((id) => queryClient.fetchQuery(questionQuery(queryClient, id))),
    );
    found.push(...read);
    const inputs = new Set(read.flatMap(({ query }) => requiredMetadata(query).questions));
    next = [...inputs].filter((id) => !asked.has(id));
    for (const id of next) asked.add(id);
  }
  return found;
}

/**
 * The saved questions `direct` names and every one they are built on, by
 * id, each once even in a cycle: as far as the cache knows what each reads.
 */
function inputsOf(client: QueryClient, direct: readonly string[]): string[] {
  const ids = new Set(direct);
  for (const id of ids) {
    const saved = client.getQueryData(questionQuery(client, id).queryKey);
    if (saved) for (const input of requiredMetadata(saved.query).questions) ids.add(input);
  }
  return [...ids];
}

/**
 * A question's metadata, or the specific reads keeping it from being ready.
 * What was read of it stays when reading it again fails, as a page does
 * (`keptRead`), and `unread` says so for the page.
 */
interface MetadataReading {
  answerKey: number;
  metadata: QuestionMetadata | undefined;
  error: unknown;
  retry: () => void;
  unread: ReadAgain | undefined;
}

/** Reading an input again, where what it held is kept after its latest reading failed. */
function readAgain(
  read:
    | {
        data: unknown;
        isError: boolean;
        isFetching: boolean;
        refetch: (options: { cancelRefetch: false }) => unknown;
      }
    | undefined,
): ReadAgain | undefined {
  if (!read?.isError || read.data === undefined) return undefined;
  return {
    retrying: read.isFetching,
    retry: () => void read.refetch({ cancelRefetch: false }),
  };
}

/**
 * A run can arrive before its metadata. The first reading binds each
 * input to that run without asking twice. A change to a known input
 * retires the answer immediately, even while another input is loading.
 * Keep the last reading through a transient failure or a retry.
 */
function useAnswerKeys(inputs: Map<string, Map<string, string>>) {
  const previous = useRef(new Map<string, { key: number; known: Map<string, string> }>());
  const next = new Map<string, { key: number; known: Map<string, string> }>();
  for (const [id, values] of inputs) {
    const before = previous.current.get(id);
    const known = new Map(before?.known);
    let changed = false;
    for (const [name, value] of values) {
      if (known.has(name) && known.get(name) !== value) changed = true;
      known.set(name, value);
    }
    next.set(id, { key: (before?.key ?? 0) + Number(changed), known });
  }
  useLayoutEffect(() => {
    previous.current = next;
  });
  return next;
}

/**
 * Read the dependencies of each question independently. A shared input
 * has one observer, but only its dependants wait for it or retry it.
 */
export function useMetadataReadings(
  queries: ReadonlyMap<string, Query>,
): ReadonlyMap<string, MetadataReading> {
  const client = useQueryClient();
  const functions = useFunctions();
  const datasources = useDatasources();
  const dependencies = new Map(
    [...queries].map(([key, query]) => [key, inputsOf(client, requiredMetadata(query).questions)]),
  );
  const ids = [...new Set([...dependencies.values()].flat())].sort();
  const questions = useQueries({
    queries: ids.map((id) => questionQuery(client, id)),
  });
  const questionAt = new Map(ids.map((id, index) => [id, questions[index]]));
  const revisions = questions
    .map((entry) => (entry.data ? `${entry.data.id}@${entry.data.revision}` : ""))
    .join(",");
  const sources = useMemo(
    () => questionInfos(questions.flatMap((entry) => (entry.data ? [entry.data] : []))),
    [revisions],
  );
  const plans = new Map<string, TablePlan>();
  const named = new Map<string, TableAddress>();
  const inputs = new Map<string, Map<string, string>>();
  const planOf = (query: Query) => planTables(client, query, (id) => sources[id]);
  const nested = new Map<string, TablePlan>();
  for (const [key, query] of queries) {
    const versions = new Map<string, string>();
    inputs.set(key, versions);
    const tracked = new Map<string, TableAddress>();
    const track = (input: Query, plan: TablePlan) => {
      if (input.type === "native" && datasources.data) {
        const access = datasources.data.datasources.find(
          (source) => source.id === input.datasourceId,
        )?.access;
        versions.set(
          input.datasourceId,
          JSON.stringify([access?.sourceLevel, access?.canWriteNative]),
        );
      }
      for (const address of plan.reads) {
        const id = addressId(address);
        tracked.set(id, address);
        const table = client.getQueryData<TableMetadata | null>(tableKey(address));
        if (table !== undefined) versions.set(id, table?.accessKey ?? "");
      }
    };
    const ids = dependencies.get(key) ?? [];
    for (const id of ids) {
      const entry = questionAt.get(id);
      if (!entry?.data) continue;
      versions.set(id, String(entry.data.revision));
      const plan = nested.get(id) ?? planOf(entry.data.query);
      nested.set(id, plan);
      track(entry.data.query, plan);
    }
    const plan = planOf(query);
    track(query, plan);
    for (const address of plan.named) tracked.set(addressId(address), address);
    for (const [id, address] of tracked) named.set(id, address);
    plans.set(key, { ...plan, named: [...tracked.values()] });
  }
  const keys = useAnswerKeys(inputs);
  const entries = useTables([...named.values()]);
  const entryAt = new Map([...named.keys()].map((id, i) => [id, entries[i]]));
  const entriesKey = JSON.stringify(
    [...named.keys()].map((id, i) => [
      id,
      entries[i]?.dataUpdatedAt,
      entries[i]?.data?.accessKey,
      entries[i]?.data === null,
      entries[i]?.data === undefined,
    ]),
  );
  const ready = useMemo(() => {
    const result = new Map<string, QuestionMetadata>();
    if (!datasources.data) return result;
    const listed = datasources.data.datasources;
    for (const [key, plan] of plans) {
      if (dependencies.get(key)?.some((id) => !sources[id]) || plan.missing.length) continue;
      const datasource = listed.find((source) => source.id === queries.get(key)?.datasourceId);
      result.set(key, questionMetadata(datasource, plan.held, sources, listed, functions));
    }
    return result;
  }, [queries, sources, entriesKey, datasources.data, functions]);

  const readings = new Map<string, MetadataReading>();
  for (const key of queries.keys()) {
    const inputs = [
      datasources,
      ...(dependencies.get(key) ?? []).map((id) => questionAt.get(id)),
      ...(plans.get(key)?.named ?? []).map((address) => entryAt.get(addressId(address))),
    ];

    readings.set(key, {
      answerKey: keys.get(key)?.key ?? 0,
      metadata: ready.get(key),
      ...failedReads(inputs),
      unread: allUnread(...inputs.map(readAgain)),
    });
  }
  return readings;
}

/** The editor's one reading, shared with the questions a dashboard shows. */
export function useQuestionMetadata(query: Query): MetadataReading {
  const queries = useMemo(() => new Map([["editor", query]]), [query]);
  const reading = useMetadataReadings(queries).get("editor");
  if (!reading) throw new Error("The editor needs one question.");
  return reading;
}
