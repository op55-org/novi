import {
  type DatasourceSummary,
  type Field,
  metadataRoutes,
  type TableMetadata,
  type TableName,
  type TableSummary,
} from "@novi/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  addressOf,
  apiQuery,
  fetchTables,
  keptRead,
  type ReadAgain,
  searchWords,
  useTables,
} from "../../../api/index.ts";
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
  /** The list on screen could not be read again. */
  unread: ReadAgain | undefined;
} {
  const list = useDatasources();
  const kept = keptRead(list);
  const sources = list.data?.datasources;
  const reading = useMemo(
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
  return { ...reading, unread: kept.unread };
}

/** How many tables one search lists. */
export const TABLES_PER_SEARCH = 50;

/**
 * Reads a data source's tables and fields for the editor's completion and
 * its reference, each a part at a time and kept in the page's cache.
 */
export interface SqlCatalog {
  /**
   * The first tables whose name holds `search` (every table, from the
   * first, when empty), and whether they are all there are.
   */
  tables(
    search: string,
    schema?: string,
    ignoreCase?: boolean,
  ): Promise<{ tables: readonly TableSummary[]; complete: boolean }>;
  /** A table found by its name, exactly; undefined when the person sees none so named. */
  table(name: TableName, ignoreCase?: boolean): Promise<TableSummary | undefined>;
  /** A table's fields, active ones in their order. */
  fields(table: TableSummary): Promise<readonly Field[]>;
}

/** The catalog of `datasourceId`, read through the page's cache. */
export function useSqlCatalog(datasourceId: string): SqlCatalog {
  const queryClient = useQueryClient();
  return useMemo(() => sqlCatalog(queryClient, datasourceId), [queryClient, datasourceId]);
}

/** Catalog lookups for one editor, shared with the reference panel. */
export function sqlCatalog(queryClient: QueryClient, datasourceId: string): SqlCatalog {
  const tables = async (text: string, schema?: string, ignoreCase = false, name?: string) => {
    const q = searchWords(text);
    const answer = await queryClient.fetchQuery(
      apiQuery(metadataRoutes.tableList, {
        params: { id: datasourceId },
        query: {
          limit: TABLES_PER_SEARCH,
          ...(q ? { q } : {}),
          ...(schema === undefined ? {} : { schema }),
          ...(name === undefined ? {} : { name }),
          ...(ignoreCase && (schema !== undefined || name !== undefined)
            ? { ignoreCase: "true" as const }
            : {}),
        },
      }),
    );
    return { tables: answer.tables, complete: answer.nextCursor === null };
  };
  return {
    tables,
    async table(name, ignoreCase = false) {
      if (name.schema !== null && !ignoreCase) {
        const [read] = await fetchTables(queryClient, [
          { datasourceId, schema: name.schema, table: name.name },
        ]);
        return read ?? undefined;
      }
      // One match in an incomplete list cannot establish uniqueness.
      const found = await tables("", name.schema ?? undefined, ignoreCase, name.name);
      if (!found.complete) return undefined;
      return found.tables.length === 1 ? found.tables[0] : undefined;
    },
    async fields(table) {
      const [read] = await fetchTables(queryClient, [addressOf(table)]);
      return activeFields(read ?? undefined);
    },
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
 * order named: each table read by its name through the page's cache.
 */
export function useNamedFields(datasourceId: string, named: readonly NamedField[]): FoundField[] {
  const read = useTables(
    named.map((each) => ({ datasourceId, schema: each.schema, table: each.table })),
  );
  return named.map((each, index) => {
    const table = read[index]?.data ?? undefined;
    const field = activeFields(table).find((candidate) => candidate.name === each.column);
    return { table, field };
  });
}

/** The field one field filter names (`useNamedFields`); none while `named` is undefined. */
export function useNamedField(datasourceId: string, named: NamedField | undefined): FoundField {
  const [found] = useNamedFields(datasourceId, named ? [named] : []);
  return found ?? { table: undefined, field: undefined };
}
