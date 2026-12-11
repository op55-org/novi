import {
  type CardQuestion as CardQuestionShown,
  type Dashboard,
  datasourceRoutes,
  type OwnedQuestion,
  type QueryColumn,
  type Question,
  questionRoutes,
  type StructuredQuery,
} from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { type QueryClient, useQueries, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { addressId, apiQuery, type TableAddress, useTables } from "../../api/index.ts";
import {
  planTables,
  type QuestionMetadata,
  questionMetadata,
  readQuestionTables,
  type TablePlan,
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
  /**
   * Why a question, or its metadata, could not be read, by question id: a
   * failed reading is a state of its own, not one still on its way. Absent
   * while it is being read again.
   */
  failures: ReadonlyMap<string, unknown>;
  /** Reads again what failed. */
  retry: () => void;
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
  const read = questions.flatMap((entry) => (entry.data ? [entry.data] : []));
  const readKey = read.map((question) => `${question.id}@${question.revision}`).join(",");
  const loaded = useMemo(() => [...read, ...local.values()], [readKey, local]);
  // A local question changes without a revision: its key is what the page reads of it.
  const localKey = useMemo(
    () =>
      JSON.stringify(
        [...local.values()].map((question) => [
          question.id,
          question.query,
          question.resultColumns,
        ]),
      ),
    [local],
  );
  const loadedKey = `${readKey};${localKey}`;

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

  const datasources = useDatasources();
  const sourcesKey = sourceQuestions.map((entry) => entry.dataUpdatedAt).join(",");
  const columns = useMemo(() => {
    const found: Record<string, { name: string; columns: QueryColumn[] }> = {};
    for (const question of [...sourceQuestions.map((entry) => entry.data), ...loaded]) {
      if (question) found[question.id] = { name: question.name, columns: question.resultColumns };
    }
    return found;
  }, [loadedKey, sourcesKey]);
  const sourcesSettled = sourceQuestions.every(
    (entry) => entry.data !== undefined || entry.isError,
  );

  // Each question's tables, planned from what the cache holds at each render (`tablesToRead`, a
  // round at a time): every card's next round is asked for together, and each answer plans again.
  const queryClient = useQueryClient();
  const plans = new Map<string, TablePlan>();
  if (enabled && sourcesSettled) {
    for (const question of loaded) {
      if (question.query.type !== "structured") continue;
      plans.set(
        question.id,
        planTables(queryClient, question.query, (id) => columns[id]),
      );
    }
  }
  const named = new Map<string, TableAddress>();
  for (const plan of plans.values()) {
    for (const address of plan.named) named.set(addressId(address), address);
  }
  const addresses = [...named.values()];
  const entries = useTables(addresses, { enabled });
  const entryAt = new Map(addresses.map((address, index) => [addressId(address), entries[index]]));
  // Tables read in one request share a time: what is planned is part of the key too.
  const entriesKey = `${[...named.keys()].join("|")};${entries
    .map((entry) => entry.dataUpdatedAt)
    .join(",")}`;
  const plansKey = [...plans].map(([id, plan]) => `${id}:${plan.missing.length}`).join(",");

  const byId = useMemo(() => {
    const map = new Map<string, CardQuestion>();
    for (const question of loaded) {
      if (question.query.type !== "structured") {
        map.set(question.id, { question, metadata: undefined });
        continue;
      }
      const plan = plans.get(question.id);
      if (!plan || plan.missing.length > 0 || !datasources.data) continue;
      const datasource = datasources.data.datasources.find(
        (entry) => entry.id === question.datasourceId,
      );
      map.set(question.id, {
        question,
        metadata: questionMetadata(datasource, plan.held, columns),
      });
    }
    return map;
  }, [loadedKey, columns, plansKey, entriesKey, datasources.data]);

  const failures = new Map<string, unknown>();
  const failed = (entry: { data?: unknown; isError: boolean; isFetching: boolean }) =>
    entry.isError && entry.data === undefined && !entry.isFetching;
  unique.forEach((id, index) => {
    const entry = questions[index];
    if (entry && failed(entry)) failures.set(id, entry.error);
  });
  for (const question of loaded) {
    if (question.query.type !== "structured" || byId.has(question.id)) continue;
    const read = plans
      .get(question.id)
      ?.named.map((address) => entryAt.get(addressId(address)))
      .find((entry) => entry !== undefined && failed(entry));
    if (read) failures.set(question.id, read.error);
    else if (failed(datasources)) failures.set(question.id, datasources.error);
  }
  const retry = useCallback(() => {
    void queryClient.refetchQueries({
      type: "active",
      predicate: (query) => query.state.status === "error",
    });
  }, [queryClient]);

  const settled = (entry: { data?: unknown; isError: boolean }) =>
    entry.data !== undefined || entry.isError;
  const ready =
    !enabled ||
    (questions.every(settled) &&
      sourcesSettled &&
      loaded.every((question) => byId.has(question.id) || failures.has(question.id)) &&
      (datasources.data !== undefined || datasources.isError));
  return { byId, ready, failures, retry };
}

/**
 * One question with its metadata, through the queries the page caches:
 * for a question about to be placed on the dashboard, which is not among
 * its cards yet. Rejects when the question cannot be had; `failed` says
 * why its metadata could not be (it is then undefined, and nothing can be
 * read from it).
 */
export async function fetchCardQuestion(
  queryClient: QueryClient,
  id: string,
): Promise<CardQuestion & { failed?: unknown }> {
  const question = await queryClient.fetchQuery(apiQuery(questionRoutes.get, { params: { id } }));
  return withMetadata(queryClient, question);
}

/** A question with the metadata of its data source, read through the page's cache. */
export async function withMetadata(
  queryClient: QueryClient,
  question: Question,
): Promise<CardQuestion & { failed?: unknown }> {
  if (question.query.type !== "structured") return { question, metadata: undefined };
  const query = question.query;
  const sourceIds = [...new Set(requiredMetadata(query).questions)];
  try {
    const [datasources, sources] = await Promise.all([
      queryClient.fetchQuery(apiQuery(datasourceRoutes.list)),
      Promise.all(
        sourceIds.map((sourceId) =>
          queryClient
            .fetchQuery(apiQuery(questionRoutes.get, { params: { id: sourceId } }))
            // A source the person may not see leaves its columns unknown, as on the page.
            .catch(() => undefined),
        ),
      ),
    ]);
    const columns: Record<string, { name: string; columns: QueryColumn[] }> = {};
    for (const source of sources) {
      if (source) columns[source.id] = { name: source.name, columns: source.resultColumns };
    }
    const plan = await readQuestionTables(queryClient, query, (id) => columns[id]);
    const datasource = datasources.datasources.find((entry) => entry.id === question.datasourceId);
    return { question, metadata: questionMetadata(datasource, plan.held, columns) };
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
