import {
  type DatasourceSummary,
  type Field,
  metadataRoutes,
  type TableMetadata,
  type TableSummary,
} from "@novi/core";
import { type QueryClient, useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { apiKey, apiQuery, call } from "../../../api/index.ts";
import { useDatasources } from "../metadata.ts";
import { languagesOf } from "./syntax.ts";

/**
 * What the SQL editor knows of a data source: its summary (the person's
 * access, its engine's lexical rules) and its tables, read a part at a
 * time as they are asked for. The whole catalog is never read: a
 * warehouse may hold tens of thousands of tables.
 */

/** The data sources the person may write SQL on, and the one a query is on. */
export function useSqlSources(datasourceId: string | null): {
  /** The query's source, as the person sees it; undefined while loading or when it is not theirs to see. */
  source: DatasourceSummary | undefined;
  /** The sources the person may write SQL on, in the list's order. */
  writable: DatasourceSummary[];
  /** Whether the list has been read. */
  loaded: boolean;
  error: unknown;
  retry: () => void;
} {
  const list = useDatasources();
  const sources = list.data?.datasources;
  return useMemo(
    () => ({
      source: sources?.find((source) => source.id === datasourceId),
      writable: (sources ?? []).filter(
        (source) => source.access.canWriteNative && languagesOf(source).length > 0,
      ),
      loaded: sources !== undefined,
      error: list.error,
      retry: () => void list.refetch(),
    }),
    [sources, datasourceId, list.error, list.refetch],
  );
}

/** How many tables one search lists. */
export const TABLES_PER_SEARCH = 50;

/** Where a table is, as SQL and tags name it. */
export interface TableName {
  schema: string | null;
  name: string;
}

/**
 * Reads a data source's tables and fields for the editor's completion and
 * its reference, each a part at a time and kept in the page's cache.
 */
export interface SqlCatalog {
  /**
   * The first tables whose name holds `search` (every table, from the
   * first, when empty), and whether they are all there are.
   */
  tables(search: string): Promise<{ tables: readonly TableSummary[]; complete: boolean }>;
  /** A table found by its name, exactly; undefined when the person sees none so named. */
  table(name: TableName): Promise<TableSummary | undefined>;
  /** A table's fields, active ones in their order. */
  fields(table: TableSummary): Promise<readonly Field[]>;
}

/** The catalog of `datasourceId`, read through the page's cache. */
export function useSqlCatalog(datasourceId: string): SqlCatalog {
  const queryClient = useQueryClient();
  return useMemo(() => sqlCatalog(queryClient, datasourceId), [queryClient, datasourceId]);
}

const STALE_MS = 60_000;

function sqlCatalog(queryClient: QueryClient, datasourceId: string): SqlCatalog {
  const tables = (search: string) =>
    queryClient
      .fetchQuery({
        ...apiQuery(metadataRoutes.tableList, {
          params: { id: datasourceId },
          query:
            search.trim() === ""
              ? { limit: TABLES_PER_SEARCH }
              : { q: search, limit: TABLES_PER_SEARCH },
        }),
        staleTime: STALE_MS,
      })
      .then((answer) => ({ tables: answer.tables, complete: answer.nextCursor === null }));
  return {
    tables,
    async table(name) {
      const { tables: found } = await tables(name.name);
      const same = (table: TableSummary) =>
        table.name === name.name && (name.schema === null || table.schema === name.schema);
      // Written without its schema, a name matches the table of that name when there is one.
      const matching = found.filter(same);
      return matching.length === 1 || name.schema !== null ? matching[0] : undefined;
    },
    async fields(table) {
      const answer = await queryClient.fetchQuery(tableFieldsQuery(datasourceId, table.id));
      return activeFields(answer.tables.find((each) => each.id === table.id));
    },
  };
}

/**
 * One table's fields, read with the route that reads several (its key
 * names the table, which the route's own key, without a body, does not).
 */
export function tableFieldsQuery(datasourceId: string, tableId: string) {
  const params = { id: datasourceId };
  return {
    queryKey: [...apiKey(metadataRoutes.tableFields), params, tableId],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      call(metadataRoutes.tableFields, { params, body: { tableIds: [tableId] } }, { signal }),
    staleTime: STALE_MS,
  };
}

/** A table's active fields, in their order. */
export function activeFields(table: TableMetadata | undefined): Field[] {
  return (table?.fields ?? [])
    .filter((field) => field.active)
    .sort((a, b) => a.position - b.position);
}

/** A field as a field filter names it: its table by schema and name, and its column. */
export interface NamedField {
  schema: string | null;
  table: string;
  column: string;
}

/** What a named field was found to be; both undefined while it is read, or when the person sees none. */
export interface FoundField {
  table: TableSummary | undefined;
  field: Field | undefined;
}

/**
 * The fields that field filters name, as the person may see them, in the
 * order named. Each table is found by a search of its name, and only its
 * own fields are read.
 */
export function useNamedFields(datasourceId: string, named: readonly NamedField[]): FoundField[] {
  const searches = useQueries({
    queries: named.map((each) => ({
      ...apiQuery(metadataRoutes.tableList, {
        params: { id: datasourceId },
        query: { q: each.table, limit: TABLES_PER_SEARCH },
      }),
      staleTime: STALE_MS,
    })),
  });
  const tables = named.map((each, index) =>
    searches[index]?.data?.tables.find(
      (table) => table.name === each.table && table.schema === each.schema,
    ),
  );
  const fields = useQueries({
    queries: tables.map((table) => ({
      ...tableFieldsQuery(datasourceId, table?.id ?? ""),
      enabled: table !== undefined,
    })),
  });
  return named.map((each, index) => {
    const table = tables[index];
    const field = activeFields(
      fields[index]?.data?.tables.find((candidate) => candidate.id === table?.id),
    ).find((candidate) => candidate.name === each.column);
    return { table, field };
  });
}

/** The field one field filter names (`useNamedFields`); none while `named` is undefined. */
export function useNamedField(datasourceId: string, named: NamedField | undefined): FoundField {
  const [found] = useNamedFields(datasourceId, named ? [named] : []);
  return found ?? { table: undefined, field: undefined };
}
