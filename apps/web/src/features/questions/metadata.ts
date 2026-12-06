import {
  type DatasourceSummary,
  datasourceRoutes,
  type Field,
  type FieldOrigin,
  type MetadataProvider,
  metadataFrom,
  metadataRoutes,
  type QueryColumn,
  questionRoutes,
  type StructuredQuery,
  type TableMetadata,
  toRelationInfo,
} from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { apiQuery } from "../../api/index.ts";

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

const tableKey = (schema: string | null, table: string) => `${schema ?? ""}\u0000${table}`;

/** Builds the page's metadata from the API's answers. */
export function questionMetadata(
  datasource: DatasourceSummary | undefined,
  tables: readonly TableMetadata[],
  questions: Readonly<Record<string, { name: string; columns: QueryColumn[] }>>,
): QuestionMetadata {
  const provider = metadataFrom(tables.map(toRelationInfo), questions);
  const byTable = new Map(tables.map((table) => [tableKey(table.schema, table.name), table]));
  const fields = new Map<string, Field>();
  for (const table of tables) {
    for (const field of table.fields) {
      fields.set(`${tableKey(table.schema, table.name)}\u0000${field.name}`, field);
    }
  }
  const table = (ref: { schema: string | null; table: string }) =>
    byTable.get(tableKey(ref.schema, ref.table));
  return {
    provider,
    datasource,
    tables,
    table,
    supports: datasource?.functions ? new Set(datasource.functions) : undefined,
    field: (origin) => fields.get(`${tableKey(origin.schema, origin.table)}\u0000${origin.column}`),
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

/** The data sources the person may use. */
export function useDatasources() {
  return useQuery(apiQuery(datasourceRoutes.list));
}

/** A data source's tables the person may see, with their fields. */
export function tablesQuery(datasourceId: string) {
  return apiQuery(metadataRoutes.tables, { params: { id: datasourceId } });
}

/**
 * The metadata of a query's data source, and of the saved questions it
 * reads; undefined while loading. `error` is the first failure.
 */
export function useQuestionMetadata(query: StructuredQuery | null): {
  metadata: QuestionMetadata | undefined;
  error: unknown;
  retry: () => void;
} {
  const datasourceId = query?.datasourceId ?? null;
  const datasources = useDatasources();
  const tables = useQuery({
    ...tablesQuery(datasourceId ?? ""),
    enabled: datasourceId !== null,
  });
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

  const metadata = useMemo(() => {
    if (!tables.data || !datasources.data || !questionsReady) return undefined;
    const datasource = datasources.data.datasources.find((entry) => entry.id === datasourceId);
    const sources: Record<string, { name: string; columns: QueryColumn[] }> = {};
    for (const question of questionData) {
      if (question) sources[question.id] = { name: question.name, columns: question.resultColumns };
    }
    return questionMetadata(datasource, tables.data.tables, sources);
  }, [tables.data, datasources.data, datasourceId, questionsReady, questionsKey]);

  const error = tables.error ?? datasources.error ?? null;
  return {
    metadata,
    error,
    retry: () => {
      void tables.refetch();
      void datasources.refetch();
    },
  };
}
