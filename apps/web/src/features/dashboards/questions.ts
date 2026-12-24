import {
  type CardQuestion as CardQuestionShown,
  type Dashboard,
  datasourceRoutes,
  type OwnedQuestion,
  type Query,
  type QueryColumn,
  type Question,
  type QuestionInfo,
  questionRoutes,
  type StructuredQuery,
} from "@novi/core";
import { type FunctionRegistry, requiredMetadata } from "@novi/query";
import { type QueryClient, useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import { apiQuery } from "../../api/index.ts";
import {
  type QuestionMetadata,
  questionInfo,
  questionMetadata,
  readQuestionTables,
  useMetadataReadings,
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
  /** The key of the inputs that affect each answer, even while its editor is loading. */
  answerKeys: ReadonlyMap<string, number>;
  /** The revision already read, independent of the state of its inputs. */
  revisions: ReadonlyMap<string, number>;
  /** By question id; a question still loading, or not to be seen, is absent. */
  byId: ReadonlyMap<string, CardQuestion>;
  /** Whether every question asked for, and its metadata, has arrived (or failed). */
  ready: boolean;
  /**
   * Why a question, or its metadata, could not be read, by question id: a
   * failed reading is a state of its own, not one still on its way. Absent
   * while it is being read again.
   */
  failures: ReadonlyMap<string, unknown>;
  /** Reads again what failed. */
  retry: (id?: string) => void;
}

/**
 * Loads questions by id, with the metadata of their data sources. A
 * question in `local` (one the dashboard's draft made or changed) is taken
 * from there instead of read.
 */
export function useCardQuestions(
  ids: readonly string[],
  enabled: boolean,
  local: ReadonlyMap<string, Question> = NONE,
): CardQuestions {
  const unique = useMemo(
    () => [...new Set(ids)].filter((id) => !local.has(id)).sort(),
    [ids.join(","), local],
  );
  const questions = useQueries({
    queries: unique.map((id) => ({
      ...apiQuery(questionRoutes.get, { params: { id } }),
      enabled,
    })),
  });
  const read = questions.flatMap((entry) => (entry.data && !entry.isError ? [entry.data] : []));
  const readKey = read.map((question) => `${question.id}@${question.revision}`).join(",");
  const loaded = useMemo(() => [...read, ...local.values()], [readKey, local]);
  const queries = useMemo(() => {
    const result = new Map<string, Query>();
    if (enabled) for (const question of loaded) result.set(question.id, question.query);
    return result;
  }, [loaded, enabled]);
  const readings = useMetadataReadings(queries);
  const byId = new Map<string, CardQuestion>();
  const failures = new Map<string, unknown>();
  const retries = new Map<string, () => void>();
  unique.forEach((id, index) => {
    const entry = questions[index];
    if (entry?.isError && !entry.isFetching) {
      failures.set(id, entry.error);
      retries.set(id, () => void entry.refetch({ cancelRefetch: false }));
    }
  });
  for (const question of loaded) {
    const reading = readings.get(question.id);
    if (question.query.type !== "structured" || reading?.metadata) {
      byId.set(question.id, { question, metadata: reading?.metadata });
    } else if (reading?.error) {
      failures.set(question.id, reading.error);
      retries.set(question.id, reading.retry);
    }
  }
  const retry = (id?: string) => {
    if (id !== undefined) retries.get(id)?.();
    else for (const again of retries.values()) again();
  };
  const ready = !enabled || ids.every((id) => byId.has(id) || failures.has(id));
  return {
    byId,
    ready,
    failures,
    retry,
    answerKeys: new Map([...readings].map(([id, reading]) => [id, reading.answerKey])),
    revisions: new Map(loaded.map((question) => [question.id, question.revision])),
  };
}

/**
 * One question with its metadata, through the queries the page caches:
 * for a question about to be placed on the dashboard, which is not among
 * its cards yet; `functions` are the app's (`useFunctions`). Rejects when
 * the question cannot be had; `failed` says why its metadata could not be
 * (it is then undefined, and nothing can be read from it).
 */
export async function fetchCardQuestion(
  queryClient: QueryClient,
  id: string,
  functions: FunctionRegistry,
): Promise<CardQuestion & { failed?: unknown }> {
  const question = await queryClient.fetchQuery(apiQuery(questionRoutes.get, { params: { id } }));
  return withMetadata(queryClient, question, functions);
}

/** A question with the metadata of its data source, read through the page's cache. */
export async function withMetadata(
  queryClient: QueryClient,
  question: Question,
  functions: FunctionRegistry,
): Promise<CardQuestion & { failed?: unknown }> {
  if (question.query.type !== "structured") return { question, metadata: undefined };
  const query = question.query;
  const sourceIds = [...new Set(requiredMetadata(query).questions)];
  try {
    const [datasources, sources] = await Promise.all([
      queryClient.fetchQuery(apiQuery(datasourceRoutes.list)),
      Promise.all(
        sourceIds.map((sourceId) =>
          queryClient.fetchQuery(apiQuery(questionRoutes.get, { params: { id: sourceId } })),
        ),
      ),
    ]);
    const columns: Record<string, QuestionInfo> = {};
    for (const source of sources) {
      if (source) columns[source.id] = questionInfo(source);
    }
    const plan = await readQuestionTables(queryClient, query, (id) => columns[id]);
    const listed = datasources.datasources;
    const datasource = listed.find((entry) => entry.id === question.datasourceId);
    return {
      question,
      metadata: questionMetadata(datasource, plan.held, columns, listed, functions),
    };
  } catch (failed) {
    return { question, metadata: undefined, failed };
  }
}

const NONE: ReadonlyMap<string, Question> = new Map();

/**
 * How many questions built on a card's question stop running when the card
 * is removed and the dashboard saved: only the dashboard's own question
 * goes with its card (to the trash). `dependents` holds the counts read
 * from their route (`questionRoutes.dependents`) by question id; a count
 * not read is none.
 */
export function stopsRunning(
  card: { questionId: string; question: CardQuestionShown },
  dependents: ReadonlyMap<string, number>,
): number {
  const question = card.question;
  return question.available && question.ownedByDashboard
    ? (dependents.get(card.questionId) ?? 0)
    : 0;
}

/**
 * One of the dashboard's own questions as its draft has it, in the shape
 * the page reads saved questions in: for wiring and drills on a card whose
 * question is not saved yet. `columns` are its columns as described where
 * it was built.
 */
export function draftQuestion(
  owned: OwnedQuestion,
  dashboard: Pick<Dashboard, "id" | "audience">,
  columns: QueryColumn[],
): Question {
  return {
    id: owned.id,
    name: owned.name,
    description: owned.description,
    collectionId: null,
    dashboardId: dashboard.id,
    datasourceId: owned.query.datasourceId,
    query: owned.query,
    visualization: owned.visualization,
    resultColumns: columns,
    revision: owned.revision ?? 1,
    archived: false,
    createdBy: null,
    updatedBy: null,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    actions: { rename: false, edit: false, move: false, trash: false, restore: false },
    canEditQuery: false,
    // It is opened by whoever may open its dashboard.
    audience: dashboard.audience,
  };
}

const EPOCH = new Date(0).toISOString();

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
