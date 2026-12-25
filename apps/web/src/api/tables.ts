import {
  isNoviError,
  metadataRoutes,
  permissionRoutes,
  type Query,
  type Question,
  questionRoutes,
  type RouteResponse,
  TABLES_PER_READ,
  type TableMetadata,
  type TableName,
} from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { type QueryClient, queryOptions, useQueries, useQueryClient } from "@tanstack/react-query";
import { apiKey, call } from "./api.ts";

/**
 * Tables with their fields, one entry for each table in the page's cache,
 * under the table's own key: its data source, schema, and name, whatever
 * screen asked and whatever route brought it. An entry holds the table as
 * the person may see it, or null when it is not there for them (it does
 * not exist, is not active, or is not theirs to see: the server answers
 * these alike). A null ages as an entry does (the cache's 30 seconds), so
 * a table granted or synced later is found when it is next read.
 *
 * The tables asked for at one moment are read together, a request of at
 * most `TABLES_PER_READ` for each data source; a table already on its way
 * is not asked for again. Ending one source's entries (a sync) or one
 * table's (an administrator's save) leaves the others.
 */

/** A table of a data source, as the page's cache keys it. */
export interface TableAddress {
  datasourceId: string;
  schema: string | null;
  table: string;
}

/** The prefix of every table entry, or of one data source's. */
export function tablesKey(datasourceId?: string): readonly unknown[] {
  const prefix = [...apiKey(metadataRoutes.tableFields), "table"];
  return datasourceId === undefined ? prefix : [...prefix, datasourceId];
}

/** The key of one table's entry. */
export function tableKey(address: TableAddress): readonly unknown[] {
  return [...tablesKey(address.datasourceId), address.schema, address.table];
}

/** A table's address from what the server says of it. */
export const addressOf = (table: Pick<TableMetadata, "datasourceId" | "schema" | "name">) => ({
  datasourceId: table.datasourceId,
  schema: table.schema,
  table: table.name,
});

/** A key for an address, to compare and to hold in maps. */
export const addressId = (address: TableAddress): string =>
  JSON.stringify([address.datasourceId, address.schema, address.table]);

/** Query options for one table's entry, read with the tables asked for at the same moment. */
export function tableQuery(queryClient: QueryClient, address: TableAddress) {
  return queryOptions<TableMetadata | null>({
    queryKey: tableKey(address),
    queryFn: async ({ signal }) => {
      let table: TableMetadata | null;
      try {
        table = await readsOf(queryClient).read(
          address.datasourceId,
          { schema: address.schema, name: address.table },
          signal,
        );
      } catch (error) {
        if (!refused(error)) throw error;
        table = null;
      }
      if (!signal.aborted) {
        if (!table) withdrawTable(queryClient, address);
        else checkChoice(queryClient, table);
      }
      return table;
    },
  });
}

/** Puts a table another route brought into its entry. */
export function holdTable(queryClient: QueryClient, table: TableMetadata): void {
  const key = tableKey(addressOf(table));
  void queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData<TableMetadata | null>(key, table);
  checkChoice(queryClient, table);
}

/**
 * Asks the server for one table by itself, for a caller who acts on how it
 * is now: neither an answer held, nor one already on its way for someone
 * else. Null where it is not there for the person. The answer is the
 * caller's alone; `holdAsked` gives it to the page.
 */
export async function askTable(
  address: TableAddress,
  signal: AbortSignal,
): Promise<TableMetadata | null> {
  const tables = [{ schema: address.schema, name: address.table }];
  try {
    const answer = await call(
      metadataRoutes.tableFields,
      { params: { id: address.datasourceId }, body: { tables } },
      { signal },
    );
    const id = addressId(address);
    return answer.tables.find((table) => addressId(addressOf(table)) === id) ?? null;
  } catch (error) {
    if (signal.aborted || !refused(error)) throw error;
    return null;
  }
}

/** Puts what `askTable` gave into the table's entry, over any read on its way since before. */
export function holdAsked(
  queryClient: QueryClient,
  address: TableAddress,
  table: TableMetadata | null,
): void {
  if (table) {
    holdTable(queryClient, table);
    return;
  }
  withdrawTable(queryClient, address);
  absent(queryClient, tableKey(address));
}

/**
 * Query options for a table read by its id (a link names a table so), the
 * answer held in its entry too, where the screens that show it read it.
 */
export function tableByIdQuery(queryClient: QueryClient, id: string, datasourceId: string) {
  return queryOptions<TableMetadata | null>({
    queryKey: apiKey(metadataRoutes.table, { params: { id } }),
    // A link is identified by id alone. Until the answer carries an address,
    // the page's source tells us which pending reads a refusal can overtake.
    meta: { datasourceId },
    queryFn: async ({ signal }) => {
      try {
        const table = await call(metadataRoutes.table, { params: { id } }, { signal });
        if (!signal.aborted) holdTable(queryClient, table);
        return table;
      } catch (error) {
        if (!refused(error) || signal.aborted) throw error;
        withdrawId(queryClient, id, datasourceId);
        if (isNoviError(error) && error.code === "forbidden") throw error;
        return null;
      }
    },
  });
}

type TableList = RouteResponse<typeof metadataRoutes.tableList>;
const listsKey = (datasourceId: string) => [
  ...apiKey(metadataRoutes.tableList),
  { id: datasourceId },
];

type SavedList = RouteResponse<typeof metadataRoutes.questions>;
const offerPaths = new Set<string>([
  metadataRoutes.tableList.path,
  metadataRoutes.questions.path,
  permissionRoutes.dataSchemas.path,
]);

function sourceOf(key: readonly unknown[]) {
  const params = key[2];
  return params && typeof params === "object" && "id" in params && typeof params.id === "string"
    ? params.id
    : undefined;
}

/** Reset cancels older reads and drops inactive parts before Back can reuse them. */
function resetOffers(
  client: QueryClient,
  source: string | undefined,
  except?: readonly unknown[],
  buildableOnly = false,
) {
  void client.resetQueries({
    predicate: (query) => {
      const key = query.queryKey;
      if (key === except || !offerPaths.has(String(key[1])) || (source && sourceOf(key) !== source))
        return false;
      if (query.state.status === "error" && query.state.fetchStatus === "idle") return false;
      if (!buildableOnly || key[1] === metadataRoutes.questions.path) return true;
      const args = key[3];
      return !!args && typeof args === "object" && "buildable" in args;
    },
  });
}

/** A view grant or a hidden table still serves a saved question. */
function checkChoice(client: QueryClient, table: TableMetadata) {
  if (table.visible && table.access.level === "query") return;
  resetOffers(client, table.datasourceId, undefined, true);
}

/** Runs may say a table is missing as a query diagnostic. A refused filter is separate. */
function refused(error: unknown): boolean {
  if (!isNoviError(error) || error.details?.parameterId !== undefined) return false;
  if (error.code === "not-found" || error.code === "forbidden") return true;
  const diagnostics = error.details?.diagnostics;
  return (
    error.code === "invalid-query" &&
    Array.isArray(diagnostics) &&
    diagnostics.some(
      (item) => item && typeof item === "object" && "code" in item && item.code === "unknown-table",
    )
  );
}

function absent(client: QueryClient, queryKey: readonly unknown[]) {
  void client.cancelQueries({ queryKey, exact: true });
  client.setQueryData(queryKey, null);
}

/** A first read under the other key has no table to compare yet. */
function recheckPending(client: QueryClient, datasourceId: string, by: "id" | "name") {
  void client.resetQueries({
    queryKey: by === "id" ? apiKey(metadataRoutes.table) : tablesKey(datasourceId),
    predicate: (query) =>
      (by === "name" || query.meta?.datasourceId === datasourceId) &&
      !query.state.data &&
      query.state.fetchStatus === "fetching",
  });
}

/** An omitted field read is definitive for that address, even when no entry was held yet. */
function withdrawTable(client: QueryClient, address: TableAddress) {
  const key = addressId(address);
  const matches = (table: TableMetadata | TableList["tables"][number]) =>
    addressId(addressOf(table)) === key;
  for (const [queryKey, table] of client.getQueriesData<TableMetadata | null>({
    queryKey: apiKey(metadataRoutes.table),
  })) {
    if (table && matches(table)) absent(client, queryKey);
  }
  recheckPending(client, address.datasourceId, "id");
  const held = client.getQueryData<TableMetadata | null>(tableKey(address));
  if (held) absent(client, apiKey(metadataRoutes.table, { params: { id: held.id } }));
  for (const [, part] of client.getQueriesData<TableList>({
    queryKey: listsKey(address.datasourceId),
  })) {
    const row = part?.tables.find(matches);
    if (row) absent(client, apiKey(metadataRoutes.table, { params: { id: row.id } }));
  }
  resetOffers(client, address.datasourceId);
}

/** A link's first read by id may fail before the table was held by name. */
function withdrawId(client: QueryClient, id: string, datasourceId: string) {
  recheckPending(client, datasourceId, "name");
  for (const [queryKey, table] of client.getQueriesData<TableMetadata | null>({
    queryKey: tablesKey(),
  })) {
    if (table?.id === id) absent(client, queryKey);
  }
  for (const [, part] of client.getQueriesData<TableList>({ queryKey: listsKey(datasourceId) })) {
    const row = part?.tables.find((table) => table.id === id);
    if (row) absent(client, tableKey(addressOf(row)));
  }
  resetOffers(client, datasourceId);
}

/** Recheck open tables and retire inactive entries under both ways of finding them. */
function resetFields(client: QueryClient, id: string | undefined) {
  void client.resetQueries({ queryKey: tablesKey(id) });
  void client.resetQueries({
    queryKey: apiKey(metadataRoutes.table),
    predicate: (entry) =>
      !id ||
      entry.meta?.datasourceId === id ||
      (entry.state.data as TableMetadata | undefined)?.datasourceId === id,
  });
}

/**
 * A run does not identify which of its inputs is gone. Withdraw the
 * sources' offers and ask again for the ones still in use. A saved input
 * may itself read another source.
 */
export function failedTableRun(
  client: QueryClient,
  query: Query | undefined,
  error: unknown,
): boolean {
  if (!refused(error)) return false;
  const ids = new Set<string>();
  const seen = new Set<string>();
  const collect = (input: Query) => {
    ids.add(input.datasourceId);
    const reads = requiredMetadata(input);
    for (const source of reads.sources) ids.add(source.datasourceId);
    for (const id of reads.questions) {
      if (seen.has(id)) continue;
      seen.add(id);
      const saved = client.getQueryData<Question>(apiKey(questionRoutes.get, { params: { id } }));
      if (saved) collect(saved.query);
    }
  };
  if (query) collect(query);
  for (const id of ids.size ? ids : [undefined]) {
    resetFields(client, id);
    resetOffers(client, id);
  }
  return true;
}

/**
 * A list can cease to offer something without a failed request. Compare
 * successive answers to the same part, never two searches or cursors.
 * Recheck the other uses: a missing choice might only have moved.
 */
export function watchTableAccess(client: QueryClient): void {
  const previous = new WeakMap<object, Set<string>>();
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const { queryKey, state } = event.query;
    if (state.data === undefined) previous.delete(event.query);
    const path = queryKey[1];
    const id = sourceOf(queryKey);
    if (
      event.action.type === "success" &&
      id &&
      (path === metadataRoutes.tableList.path || path === metadataRoutes.questions.path)
    ) {
      if (!state.data) return;
      const part = state.data as TableList | SavedList;
      const ids = new Set(("tables" in part ? part.tables : part.questions).map((row) => row.id));
      const before = previous.get(event.query);
      previous.set(event.query, ids);
      if (before && [...before].some((key) => !ids.has(key))) {
        resetOffers(client, id, queryKey);
        resetFields(client, id);
      }
      return;
    }
    if (event.action.type !== "error" || !refused(event.action.error)) return;
    if (path !== questionRoutes.get.path && !offerPaths.has(String(path))) return;
    if (state.data !== undefined)
      void client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
    if (path === questionRoutes.get.path) {
      const question = state.data as Question | undefined;
      if (question) failedTableRun(client, question.query, event.action.error);
      else {
        const source = client
          .getQueriesData<SavedList>({ queryKey: apiKey(metadataRoutes.questions) })
          .find(([, part]) => part?.questions.some((item) => item.id === id))?.[0];
        const from = source ? sourceOf(source) : undefined;
        resetOffers(client, from);
        resetFields(client, from);
      }
      return;
    }
    if (!id) return;
    resetOffers(client, id, queryKey);
    if (path !== metadataRoutes.tableList.path) {
      // A saved or schema list cannot decide whether a table exists.
      // End older entries, leaving the table's own read to decide.
      resetFields(client, id);
      return;
    }
    // A list refusal only decides that list. Recheck open details under
    // their own permission, without reporting a deletion on their behalf.
    const cache = client.getQueryCache();
    for (const entry of [
      ...cache.findAll({ queryKey: tablesKey(id) }),
      ...cache.findAll({
        queryKey: apiKey(metadataRoutes.table),
        predicate: (query) =>
          query.meta?.datasourceId === id ||
          (query.state.data as TableMetadata | undefined)?.datasourceId === id,
      }),
    ]) {
      const exact = { queryKey: entry.queryKey, exact: true };
      if (!entry.isActive()) absent(client, entry.queryKey);
      else if (entry.state.data === undefined) void client.resetQueries(exact);
      else void client.invalidateQueries(exact);
    }
  });
}

/**
 * Publish one save under both keys. Cancellation reverts a pending read
 * synchronously, before the write. A part still on its way might contain
 * this table, and a rename can add a match as well as take one away.
 */
export function savedTable(
  client: QueryClient,
  table: TableMetadata,
  changed: readonly string[],
): void {
  const byId = apiKey(metadataRoutes.table, { params: { id: table.id } });
  for (const queryKey of [byId, tableKey(addressOf(table))]) {
    void client.cancelQueries({ queryKey, exact: true });
    client.setQueryData(queryKey, table);
  }
  if (changed.length === 0) return;
  const queryKey = listsKey(table.datasourceId);
  void client.resetQueries({
    queryKey,
    predicate: (query) => {
      const input = query.queryKey[3];
      return (
        query.state.fetchStatus === "fetching" ||
        (typeof input === "object" &&
          input !== null &&
          ((changed.includes("displayName") && "q" in input) ||
            (changed.includes("visible") && "buildable" in input)))
      );
    },
  });
  const { fields: _, large: _large, accessKey: _accessKey, ...summary } = table;
  client.setQueriesData<TableList>({ queryKey }, (part) => {
    if (!part?.tables.some((row) => row.id === table.id)) return undefined;
    return { ...part, tables: part.tables.map((row) => (row.id === table.id ? summary : row)) };
  });
}

/**
 * Marks what the page holds of a source's tables stale, after a sync: each
 * table's entry, its lists of tables, and its tables read by id. Other
 * sources' are left.
 */
export function endSourceTables(queryClient: QueryClient, datasourceId: string): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: tablesKey(datasourceId) }),
    queryClient.invalidateQueries({
      queryKey: [...apiKey(metadataRoutes.tableList), { id: datasourceId }],
    }),
    queryClient.invalidateQueries({
      queryKey: apiKey(metadataRoutes.table),
      predicate: (query) =>
        (query.state.data as Partial<TableMetadata> | undefined)?.datasourceId === datasourceId,
    }),
  ]).then(() => undefined);
}

/** The entries of `addresses`, kept and read through the page's cache. */
export function useTables(addresses: readonly TableAddress[], options: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient();
  return useQueries({
    queries: addresses.map((address) => ({
      ...tableQuery(queryClient, address),
      enabled: options.enabled ?? true,
    })),
  });
}

/**
 * Reads the entries of `addresses` that are not held or are stale, and
 * gives each: the table, or null where it is not there for the person.
 * When `signal` ends first, the answer is disowned, and the reads nobody
 * else waits for are stopped.
 */
export async function fetchTables(
  queryClient: QueryClient,
  addresses: readonly TableAddress[],
  signal?: AbortSignal,
): Promise<(TableMetadata | null)[]> {
  if (signal?.aborted) throw abortReason(signal);
  const waiting = waitersOf(queryClient);
  const ids = addresses.map(addressId);
  for (const id of ids) waiting.set(id, (waiting.get(id) ?? 0) + 1);
  let left = false;
  /** This caller no longer waits; a read nobody else waits for or watches is stopped. */
  const leave = (stop: boolean) => {
    if (left) return;
    left = true;
    addresses.forEach((address, index) => {
      const id = ids[index] ?? addressId(address);
      const count = (waiting.get(id) ?? 1) - 1;
      if (count > 0) waiting.set(id, count);
      else waiting.delete(id);
      if (!stop || count > 0) return;
      const entry = queryClient.getQueryCache().find({ queryKey: tableKey(address), exact: true });
      if (entry && entry.getObserversCount() === 0 && entry.state.fetchStatus === "fetching") {
        void queryClient.cancelQueries({ queryKey: tableKey(address), exact: true });
      }
    });
  };
  const reads = Promise.all(
    addresses.map((address) => queryClient.fetchQuery(tableQuery(queryClient, address))),
  );
  return new Promise((resolve, reject) => {
    const abort = () => {
      leave(true);
      reject(abortReason(signal));
    };
    signal?.addEventListener("abort", abort, { once: true });
    reads.then(
      (tables) => {
        signal?.removeEventListener("abort", abort);
        leave(false);
        resolve(tables);
      },
      (error: unknown) => {
        signal?.removeEventListener("abort", abort);
        leave(false);
        reject(error);
      },
    );
  });
}

/** How many callers of `fetchTables` wait for each entry, by address, for each cache. */
const waiters = new WeakMap<QueryClient, Map<string, number>>();

function waitersOf(queryClient: QueryClient): Map<string, number> {
  let found = waiters.get(queryClient);
  if (!found) {
    found = new Map();
    waiters.set(queryClient, found);
  }
  return found;
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("The read was stopped.", "AbortError");
}

/** One table asked for, until its answer comes. */
interface Waiter {
  name: TableName;
  resolve: (table: TableMetadata | null) => void;
  reject: (error: unknown) => void;
  /** Its reader left: it is not answered, and a request it alone waits for is stopped. */
  gone: boolean;
  onGone?: () => void;
}

/**
 * Gathers the tables asked for in one moment into requests of at most
 * `TABLES_PER_READ` for each data source. A request whose every waiter
 * left is stopped.
 */
class TableReads {
  #queued = new Map<string, Waiter[]>();
  #scheduled = false;

  read(datasourceId: string, name: TableName, signal?: AbortSignal): Promise<TableMetadata | null> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const waiter: Waiter = { name, resolve, reject, gone: false };
      signal?.addEventListener(
        "abort",
        () => {
          waiter.gone = true;
          reject(abortReason(signal));
          waiter.onGone?.();
        },
        { once: true },
      );
      const queue = this.#queued.get(datasourceId) ?? [];
      queue.push(waiter);
      this.#queued.set(datasourceId, queue);
      if (!this.#scheduled) {
        this.#scheduled = true;
        // Every table a render asks for is asked for before this runs.
        setTimeout(() => this.#flush(), 0);
      }
    });
  }

  #flush(): void {
    this.#scheduled = false;
    const queued = this.#queued;
    this.#queued = new Map();
    for (const [datasourceId, waiters] of queued) {
      const live = waiters.filter((waiter) => !waiter.gone);
      const byName = new Map<string, Waiter[]>();
      for (const waiter of live) {
        const id = JSON.stringify([waiter.name.schema, waiter.name.name]);
        byName.set(id, [...(byName.get(id) ?? []), waiter]);
      }
      const names = [...byName.keys()];
      for (let start = 0; start < names.length; start += TABLES_PER_READ) {
        this.#request(
          datasourceId,
          names.slice(start, start + TABLES_PER_READ).map((id) => byName.get(id) ?? []),
        );
      }
    }
  }

  /** One request for the tables `groups` wait for, each group the waiters of one table. */
  #request(datasourceId: string, groups: Waiter[][]): void {
    const controller = new AbortController();
    const waiters = groups.flat();
    const leave = () => {
      if (waiters.every((waiter) => waiter.gone)) controller.abort();
    };
    for (const waiter of waiters) waiter.onGone = leave;
    const names = groups.flatMap((group) => (group[0] ? [group[0].name] : []));
    call(
      metadataRoutes.tableFields,
      { params: { id: datasourceId }, body: { tables: names } },
      { signal: controller.signal },
    ).then(
      (answer) => {
        const found = new Map(
          answer.tables.map((table) => [JSON.stringify([table.schema, table.name]), table]),
        );
        for (const waiter of waiters) {
          if (waiter.gone) continue;
          waiter.resolve(found.get(JSON.stringify([waiter.name.schema, waiter.name.name])) ?? null);
        }
      },
      (error: unknown) => {
        for (const waiter of waiters) if (!waiter.gone) waiter.reject(error);
      },
    );
  }
}

/** Each cache's reads, so tests and pages with caches of their own read apart. */
const reads = new WeakMap<QueryClient, TableReads>();

function readsOf(queryClient: QueryClient): TableReads {
  let found = reads.get(queryClient);
  if (!found) {
    found = new TableReads();
    reads.set(queryClient, found);
  }
  return found;
}
