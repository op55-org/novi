import { type QueryColumn, type Question, questionRoutes, type StructuredQuery } from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { apiQuery } from "../../api/index.ts";
import {
  type QuestionMetadata,
  questionMetadata,
  tablesQuery,
  useDatasources,
} from "../questions/metadata.ts";

/**
 * The questions a dashboard's cards show, with the metadata the query
 * library needs to read them: what a filter can be wired to on each, what a
 * click on one means, and which drills it offers. Loaded only when the page
 * needs them (editing, a click), from routes that answer with what the
 * person may see.
 */
export interface CardQuestion {
  question: Question;
  /** Undefined for a question written in SQL, which the library does not read. */
  metadata: QuestionMetadata | undefined;
}

export interface CardQuestions {
  /** By question id; a question still loading, or not to be seen, is absent. */
  byId: ReadonlyMap<string, CardQuestion>;
  /** Whether every question asked for, and its metadata, has arrived (or failed). */
  ready: boolean;
}

/** Loads questions by id, with the metadata of their data sources. */
export function useCardQuestions(ids: readonly string[], enabled: boolean): CardQuestions {
  const unique = useMemo(() => [...new Set(ids)].sort(), [ids.join(",")]);
  const questions = useQueries({
    queries: unique.map((id) => ({
      ...apiQuery(questionRoutes.get, { params: { id } }),
      enabled,
    })),
  });
  const loaded = questions.flatMap((entry) => (entry.data ? [entry.data] : []));
  const loadedKey = loaded.map((question) => `${question.id}@${question.revision}`).join(",");

  // The saved questions these questions are built on, for their columns.
  const sources = useMemo(() => {
    const found = new Set<string>();
    for (const question of loaded) {
      if (question.query.type !== "structured") continue;
      for (const id of requiredMetadata(question.query).questions) found.add(id);
    }
    return [...found].sort();
  }, [loadedKey]);
  const sourceQuestions = useQueries({
    queries: sources.map((id) => ({
      ...apiQuery(questionRoutes.get, { params: { id } }),
      enabled,
    })),
  });

  const datasourceIds = useMemo(
    () =>
      [
        ...new Set(
          loaded
            .filter((question) => question.query.type === "structured")
            .map((q) => q.datasourceId),
        ),
      ].sort(),
    [loadedKey],
  );
  const datasources = useDatasources();
  const tables = useQueries({
    queries: datasourceIds.map((id) => ({ ...tablesQuery(id), enabled })),
  });

  const tablesKey = tables.map((entry) => entry.dataUpdatedAt).join(",");
  const sourcesKey = sourceQuestions.map((entry) => entry.dataUpdatedAt).join(",");
  const byId = useMemo(() => {
    const columns: Record<string, { name: string; columns: QueryColumn[] }> = {};
    for (const entry of [...sourceQuestions, ...questions]) {
      const question = entry.data;
      if (question) columns[question.id] = { name: question.name, columns: question.resultColumns };
    }
    const metadataBySource = new Map<string, QuestionMetadata>();
    datasourceIds.forEach((id, index) => {
      const answer = tables[index]?.data;
      if (!answer || !datasources.data) return;
      const datasource = datasources.data.datasources.find((entry) => entry.id === id);
      metadataBySource.set(id, questionMetadata(datasource, answer.tables, columns));
    });
    const map = new Map<string, CardQuestion>();
    for (const question of loaded) {
      const metadata =
        question.query.type === "structured"
          ? metadataBySource.get(question.datasourceId)
          : undefined;
      if (question.query.type === "structured" && !metadata) continue;
      map.set(question.id, { question, metadata });
    }
    return map;
  }, [loadedKey, tablesKey, sourcesKey, datasources.data]);

  const settled = (entry: { data?: unknown; isError: boolean }) =>
    entry.data !== undefined || entry.isError;
  const ready =
    !enabled ||
    (questions.every(settled) &&
      sourceQuestions.every(settled) &&
      tables.every(settled) &&
      (datasources.data !== undefined || datasources.isError));
  return { byId, ready };
}

/** Whether the person may build on a card's question: open it as a new one, drill through it. */
export function canExplore(entry: CardQuestion | undefined): entry is CardQuestion & {
  question: Question & { query: StructuredQuery };
  metadata: QuestionMetadata;
} {
  return (
    entry !== undefined &&
    entry.question.query.type === "structured" &&
    entry.metadata?.canQuery(entry.question.query) === true
  );
}
