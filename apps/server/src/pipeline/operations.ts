import {
  type CardWiring,
  type DashboardDraftRun,
  NoviError,
  newId,
  type Parameter,
  type ParameterValues,
  type Query,
  type StructuredQuery,
} from "@novi/core";
import type { ParameterWiring } from "@novi/query";
import type { SqlParam } from "@novi/sql";
import { and, eq } from "drizzle-orm";
import { contentAllows, unseen } from "../access/checker.ts";
import { type DashboardTarget, draftRunJudge } from "../content/dashboards.ts";
import { canSeeQuestion } from "../content/questions.ts";
import { inIds } from "../db/arrays.ts";
import { dashboardCards, dashboards } from "../db/schema.ts";
import { lostNames } from "./lost-names.ts";
import { columnsForSave } from "./native-names.ts";
import { digestOf } from "./readings.ts";
import {
  compileOnly,
  inTurn,
  type RunEnvironment,
  type RunSpec,
  runHeld,
  startingRun,
  takeTurn,
} from "./run.ts";
import { errorEvent, type RunStream } from "./stream.ts";
import type { Turn } from "./turns.ts";

/**
 * The operations that run queries, each with its own rules, all through
 * `runQuery`:
 *
 * | Operation | Runs | As |
 * | --- | --- | --- |
 * | `runQuestion` | A saved question by id, with values for its own tags | saved |
 * | `runDashboard` | Cards' questions with the dashboard's filters through each card's wiring | saved |
 * | `runDashboardDraft` | The cards of a dashboard's draft with its filters through their wiring | saved, or composed for a query of the draft |
 * | `runAdHoc` | A query the client sent | composed |
 * | `statementOf` | Nothing: the SQL a structured query compiles to | composed, and `native` |
 *
 * Value lists for filter widgets are in `values.ts`.
 */

/** How a run should read: `fresh` skips the cache (Refresh, auto-refresh). */
export interface RunChoices {
  fresh?: boolean | undefined;
}

/**
 * Runs one query and writes it to the stream: `started`, then the result
 * (whole or in pieces) or `error`. The result's memory is held until it has
 * been written. The stream is told what the run is doing, for heartbeats.
 */
async function runOne(
  env: RunEnvironment,
  stream: RunStream,
  spec: Omit<RunSpec, "runId">,
  key?: string,
): Promise<void> {
  const runId = newId(env.services.clock.now().getTime());
  const slot = key ?? "";
  await stream.emit(
    key === undefined ? { type: "started", runId } : { type: "started", runId, key },
  );

  try {
    const held = await runHeld(
      { ...env, progress: (state) => stream.state(slot, state) },
      { ...spec, runId },
    );
    try {
      await stream.result(held.result, key, held.questionRevision ?? undefined);
    } finally {
      held.release();
    }
  } catch (error) {
    await stream.emit(errorEvent(error, key));
  }
}

/** Runs a saved question as saved; streams `started`, then `result` or `error`. */
export async function runQuestion(
  env: RunEnvironment,
  stream: RunStream,
  questionId: string,
  values: ParameterValues,
  choices: RunChoices = {},
): Promise<void> {
  await runOne(env, stream, {
    kind: "question",
    origin: "saved",
    source: { type: "question", questionId },
    values,
    fresh: choices.fresh,
  });
}

/**
 * Runs a query the client composed; streams `started`, then `result` or
 * `error`. A draft of a saved question (`draftOf`) names its columns as
 * the question will once it is saved so.
 */
export async function runAdHoc(
  env: RunEnvironment,
  stream: RunStream,
  query: Query,
  values: ParameterValues,
  choices: RunChoices & { draftOf?: string | undefined } = {},
): Promise<void> {
  const { draftOf } = choices;
  let namedAs: RunSpec["namedAs"];
  if (draftOf !== undefined) {
    try {
      env = startingRun(env);
      namedAs = await inTurn(env, () => draftNames(env, draftOf, query));
    } catch (error) {
      await stream.emit(errorEvent(error));
      return;
    }
  }
  await runOne(env, stream, {
    kind: "ad-hoc",
    origin: "composed",
    source: { type: "query", query },
    values,
    fresh: choices.fresh,
    namedAs,
  });
}

/**
 * What names the columns of SQL drafted over a saved question: the history
 * the question would have were it saved with it now, as the save computes
 * it. One that is gone, or that the person may not see, names nothing, as
 * for a question not saved yet: nothing here says which of these it is.
 */
async function draftNames(
  env: RunEnvironment,
  questionId: string,
  query: Query,
): Promise<RunSpec["namedAs"]> {
  if (query.type !== "native") return undefined;
  const { services, scope } = env;
  const question = (await scope.stored(questionId))?.row;
  if (!question || !(await canSeeQuestion(services, scope.checker, question))) return undefined;
  const { id, resultColumns, visualization } = question;
  if (digestOf(question.query) === digestOf(query))
    return { id, columns: resultColumns, settings: visualization.settings };
  const lost = await lostNames(services, scope.checker, question);
  const columns = await columnsForSave(services.db, services.engines, question, null, query, lost);
  return { id, columns };
}

/**
 * Refuses a download or a window for a revision of a question that is not
 * its current one (a conflict in `refusal`'s words, or `refusal`), to
 * someone who may see it: its collection and its data
 * (`canSeeQuestion`). Anyone else is refused by the run, as for a question
 * that does not exist or whose data they may not see, whatever revision
 * they sent, so a revision tells them nothing. The run reads the question
 * through the same scope, so it reads the revision checked here.
 */
export async function requireQuestionAt(
  env: RunEnvironment,
  questionId: string,
  revision: number,
  refusal: string | NoviError,
): Promise<void> {
  const question = await env.scope.question(questionId);
  if (!question) return;
  if (!(await canSeeQuestion(env.services, env.scope.checker, question))) return;
  if (question.revision === revision) return;
  throw typeof refusal === "string" ? new NoviError("conflict", refusal) : refusal;
}

/** A dashboard the subject may see, or the refusal. */
export async function visibleDashboard(env: RunEnvironment, id: string) {
  env.scope.checker.requireReportItem("dashboard", id);
  const [dashboard] = await env.services.db.select().from(dashboards).where(eq(dashboards.id, id));
  if (!dashboard) throw unseen("dashboard");
  const level = await env.scope.checker.collectionLevel(dashboard.collectionId);
  if (!contentAllows(level, "view")) throw unseen("dashboard");
  return dashboard;
}

/**
 * Runs dashboard cards in one stream: each card's events carry its id as
 * `key`, results come in the order they finish, and the stream ends with
 * `done`. Each card is judged as its question; one the person may not see
 * fails alone with `forbidden`, saying nothing of the question. Identical
 * statements running at once execute once. Filter values are by parameter
 * id; one the dashboard does not have refuses the whole run.
 */
export async function runDashboard(
  env: RunEnvironment,
  stream: RunStream,
  dashboardId: string,
  cardIds: readonly string[],
  values: ParameterValues,
  choices: RunChoices = {},
): Promise<void> {
  try {
    await runCards(env, stream, dashboardId, cardIds, values, choices);
  } catch (error) {
    // A refusal of the whole dashboard has no card's key.
    await stream.emit(errorEvent(error));
  }
  await stream.emit({ type: "done" });
}

async function runCards(
  env: RunEnvironment,
  stream: RunStream,
  dashboardId: string,
  cardIds: readonly string[],
  values: ParameterValues,
  choices: RunChoices,
): Promise<void> {
  const wanted = [...new Set(cardIds)];
  const { parameters, byId } = await inTurn(env, async () => {
    const dashboard = await visibleDashboard(env, dashboardId);
    const parameters = new Map(dashboard.parameters.map((parameter) => [parameter.id, parameter]));
    const unknown = Object.keys(values).find((id) => !parameters.has(id));
    if (unknown !== undefined) {
      throw new NoviError("invalid-request", `This dashboard has no filter "${unknown}".`);
    }
    const cards = await env.services.db
      .select()
      .from(dashboardCards)
      .where(and(eq(dashboardCards.dashboardId, dashboardId), inIds(dashboardCards.id, wanted)));
    // A visitor's run reads the questions of its publication, not these.
    if (!env.scope.checker.link) {
      await env.scope.loadQuestions(cards.flatMap((card) => card.questionId ?? []));
    }
    return { parameters, byId: new Map(cards.map((card) => [card.id, card])) };
  });

  const runCard = async (cardId: string) => {
    if (env.signal.aborted) return;
    const card = byId.get(cardId);
    if (card?.kind !== "question" || card.questionId === null) {
      await stream.emit(errorEvent(noSuchCard(), cardId));
      return;
    }
    const wiring = wiringOf(card.wiring, parameters);
    await runOne(
      env,
      stream,
      {
        kind: "card",
        origin: "saved",
        source: { type: "question", questionId: card.questionId },
        dashboardId,
        wiring,
        values,
        fresh: choices.fresh,
      },
      cardId,
    );
  };

  // A dashboard runs no more of its cards at once than its viewer may run
  // queries, so it holds at most that many results that are not yet written.
  await inTurns(wanted, env.services.pipeline.limits.perUser, runCard);
}

const noSuchCard = () =>
  new NoviError("not-found", "There is no such question card on this dashboard.");

/** A card's wires with the filters they carry; a wire to a filter the dashboard does not have carries none. */
export function wiringOf(
  wires: readonly CardWiring[],
  parameters: ReadonlyMap<string, Parameter>,
): ParameterWiring[] {
  return wires.flatMap((wire) => {
    const parameter = parameters.get(wire.parameterId);
    return parameter ? [{ parameter, target: wire.target }] : [];
  });
}

/**
 * Runs the cards of a dashboard's draft (the editor's) in one stream, as
 * `runDashboard` runs saved cards: each card as the draft holds it, with
 * the draft's filters through its wiring. The person must be able to save
 * the dashboard, or the whole run is refused as the save would be. Each
 * card is judged as what it is: a saved question as a run of it as saved
 * (refused, not hidden, where the dashboard as stored shows it; as one
 * that does not exist otherwise), a query of the draft as a query the
 * person composed. Before it runs, each wire that is not the stored card's
 * own is judged as the save judges it, by the same function; one that
 * fails is that card's error, in the save's words, and nothing of the
 * card runs.
 */
export async function runDashboardDraft(
  env: RunEnvironment,
  stream: RunStream,
  target: DashboardTarget,
  draft: DashboardDraftRun,
  cardIds: readonly string[],
  values: ParameterValues,
  choices: RunChoices = {},
): Promise<void> {
  try {
    await runDraftCards(env, stream, target, draft, cardIds, values, choices);
  } catch (error) {
    await stream.emit(errorEvent(error));
  }
  await stream.emit({ type: "done" });
}

async function runDraftCards(
  env: RunEnvironment,
  stream: RunStream,
  target: DashboardTarget,
  draft: DashboardDraftRun,
  cardIds: readonly string[],
  values: ParameterValues,
  choices: RunChoices,
): Promise<void> {
  const judge = await inTurn(env, () =>
    draftRunJudge(env.services, env.scope.checker, target, draft),
  );
  const parameters = new Map(draft.parameters.map((parameter) => [parameter.id, parameter]));
  const unknown = Object.keys(values).find((id) => !parameters.has(id));
  if (unknown !== undefined) {
    throw new NoviError("invalid-request", `This dashboard has no filter "${unknown}".`);
  }
  // The judge has held the draft to the save's bounds: its cards' ids among them.
  const byId = new Map(draft.cards.map((card) => [card.id, card]));
  const wanted = [...new Set(cardIds)];

  const runCard = async (cardId: string) => {
    if (env.signal.aborted) return;
    const card = byId.get(cardId);
    if (!card) {
      await stream.emit(errorEvent(noSuchCard(), cardId));
      return;
    }
    // The card is judged in the turn its run then prepares in, so judging is part of its preparing.
    const run = startingRun(env);
    let turn: Turn;
    let wires: CardWiring[];
    let namedAs: RunSpec["namedAs"];
    try {
      turn = await takeTurn(run, "card");
    } catch (error) {
      await stream.emit(errorEvent(error, cardId));
      return;
    }
    try {
      wires = await judge.card(card);
      if (card.query) namedAs = await draftNames(env, card.questionId, card.query);
    } catch (error) {
      turn.end();
      await stream.emit(errorEvent(error, cardId));
      return;
    }
    const wiring = wiringOf(wires, parameters);
    const common = {
      dashboardId: "id" in target ? target.id : undefined,
      wiring,
      values,
      fresh: choices.fresh,
    };
    try {
      await runOne(
        { ...run, turn },
        stream,
        card.query
          ? {
              ...common,
              kind: "card",
              origin: "composed",
              source: { type: "query", query: card.query },
              namedAs,
            }
          : {
              ...common,
              kind: judge.shows(card.questionId) ? "card" : "question",
              origin: "saved",
              source: { type: "question", questionId: card.questionId },
            },
        cardId,
      );
    } finally {
      turn.end();
    }
  };

  await inTurns(wanted, env.services.pipeline.limits.perUser, runCard);
}

/** Calls `work` for each item, at most `width` at a time. */
export async function inTurns<T>(
  items: readonly T[],
  width: number,
  work: (item: T) => Promise<void>,
) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, items.length)) }, lane));
}

/** The statement a structured query the client composed compiles to. Needs `native` on its source. */
export function statementOf(
  env: RunEnvironment,
  query: StructuredQuery,
): Promise<{ text: string; params: SqlParam[] }> {
  return compileOnly(env, { kind: "ad-hoc", origin: "composed", source: { type: "query", query } });
}
