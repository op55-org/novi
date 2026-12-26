import { type CardWiring, dashboardRoutes } from "./api/dashboards.ts";
import { AUTO_VISUALIZATION } from "./api/questions.ts";
import { runRoutes } from "./api/runs.ts";
import type { ErrorBody } from "./errors.ts";
import { newId } from "./ids.ts";
import type { Parameter, ParameterTarget, Query, TemplateTag } from "./query.ts";
import type { RouteContract } from "./route.ts";

/**
 * Requests about a dashboard that Novi refuses, each with its answer. The
 * server's tests send them to its routes, and the web app's tests to the
 * API in memory its screens are tested on, so that one refuses what the
 * other does, in the same words and at the same places. For tests only
 * (`@novi/core/fixtures`).
 */

/** What the requests are about, as the test that sends them made it. */
export interface RefusalPlace {
  /** A collection the editor may add to. */
  collectionId: string;
  /** Another, put in the trash. */
  trashedId: string;
  /**
   * A dashboard at revision 1 with the filter `filter` and one card, of the
   * saved question `question`, wired to it by `wire`. The editor may do
   * everything; the viewer may change the dashboard, and see its question,
   * but not query what it reads.
   */
  dashboard: { id: string; name: string; cardId: string };
  question: { id: string; query: Query };
  filter: Parameter & { type: "text" };
  wire: CardWiring;
  /** A question that belongs to another dashboard. */
  elsewhereId: string;
}

export interface RefusedRequest {
  /** What is wrong with it. */
  name: string;
  who: "editor" | "viewer";
  route: RouteContract;
  params: Record<string, string>;
  body: unknown;
  /** The answer's status: 200 for a run, whose stream says what was refused. */
  status: number;
  /** The card a run refuses, where it refuses that card alone. */
  cardId?: string;
  error: ErrorBody["error"];
}

const STALE =
  "Someone saved this dashboard since you opened it. Reload it to see their changes, then make yours again.";
const NO_QUESTION = "There is no such question, or you do not have access to it.";

/** The first of a refused body's issues, as every route gives it. */
const issue = (path: string, message: string): ErrorBody["error"] => ({
  code: "invalid-request",
  message: `The request is not valid: ${message} (${path}).`,
  details: { issues: [{ path, message }] },
});

/** The requests, for a dashboard and a person's rights as `at` has them. */
export function refusedDashboardRequests(at: RefusalPlace): RefusedRequest[] {
  const box = { tabId: null, x: 0, y: 0, w: 8, h: 4 };
  const document = {
    name: "Shop",
    description: null,
    parameters: [] as Parameter[],
    tabs: [],
    cards: [] as unknown[],
  };
  const stored = {
    ...document,
    name: at.dashboard.name,
    parameters: [at.filter],
    cards: [
      {
        ...box,
        id: at.dashboard.cardId,
        kind: "question",
        questionId: at.question.id,
        wiring: [at.wire],
      },
    ],
  };
  const { create, save } = dashboardRoutes;
  const params = { id: at.dashboard.id };

  /** The same document, refused alike as a first save and as a save of the dashboard. */
  const either = (
    name: string,
    change: Partial<typeof document> & { questions?: unknown[] },
    status: number,
    error: ErrorBody["error"],
  ): RefusedRequest[] => [
    {
      name: `${name}, on a first save`,
      who: "editor",
      route: create,
      params: {},
      body: { ...document, ...change, collectionId: at.collectionId },
      status,
      error,
    },
    {
      name: `${name}, on a save`,
      who: "editor",
      route: save,
      params,
      body: { ...document, ...change, revision: 1 },
      status,
      error,
    },
  ];
  const owned = (change: object) => {
    const id = newId();
    const question = {
      id,
      name: "Every order",
      description: null,
      query: at.question.query,
      visualization: AUTO_VISUALIZATION,
      ...change,
    };
    return {
      questions: [question],
      cards: [{ ...box, id: newId(), kind: "question", questionId: question.id }],
    };
  };
  /** A preview of the stored card with its filter changed, by someone who may not wire it anew. */
  const preview = (name: string, filter: Parameter): RefusedRequest => ({
    name,
    who: "viewer",
    route: runRoutes.dashboard,
    params,
    body: {
      cardIds: [at.dashboard.cardId],
      draft: {
        parameters: [filter],
        cards: [{ id: at.dashboard.cardId, questionId: at.question.id, wiring: [at.wire] }],
      },
    },
    status: 200,
    cardId: at.dashboard.cardId,
    error: {
      code: "forbidden",
      message: `You may not filter this card by “${filter.name}”: that needs permission to query what its question reads. Ask an administrator for it.`,
      details: { parameterId: filter.id },
    },
  });
  const otherwise = { ...at.filter, operator: "not-equals" as const };

  /**
   * A filter wired to a card of the dashboard's own that it does not fit,
   * refused alike by a first save, a save, and a preview, which refuses the
   * card alone.
   */
  const unfit = (
    name: string,
    filter: Partial<Parameter>,
    query: Query,
    target: ParameterTarget,
    message: string,
  ): RefusedRequest[] => {
    const parameter = { ...at.filter, ...filter } as Parameter;
    const { questions, cards } = owned({ query });
    const wiring = [{ parameterId: parameter.id, target }];
    const wired = cards.map((card) => ({ ...card, wiring }));
    const error: ErrorBody["error"] = {
      code: "invalid-request",
      message,
      details: { parameterId: parameter.id },
    };
    const run = (where: string, route: RouteContract, id: string): RefusedRequest[] =>
      wired.map((card) => ({
        name: `${name}, on a preview ${where}`,
        who: "editor",
        route,
        params: { id },
        body: {
          cardIds: [card.id],
          draft: {
            parameters: [parameter],
            cards: [{ id: card.id, questionId: card.questionId, query, wiring }],
          },
        },
        status: 200,
        cardId: card.id,
        error,
      }));
    return [
      ...either(name, { parameters: [parameter], questions, cards: wired }, 400, error),
      ...run("of a new dashboard", runRoutes.newDashboard, at.collectionId),
      ...run("of the dashboard", runRoutes.dashboard, at.dashboard.id),
    ];
  };
  const field = { schema: null, table: "orders", column: "status" };
  const sql = (tag: Partial<TemplateTag> = {}): Query => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: at.question.query.datasourceId,
    text: "SELECT count(*) AS orders FROM orders WHERE {{status}}",
    tags: [{ name: "status", kind: "field-filter", type: "text", field, ...tag }],
  });
  const variable: ParameterTarget = { type: "tag", name: "status" };
  const mistyped = {
    cardIds: [at.dashboard.cardId],
    draft: { parameters: [], cards: "all of them" },
  };
  const notAList = issue("body.draft.cards", "Invalid input: expected array, received string");

  return [
    {
      name: "a dashboard without a name",
      who: "editor",
      route: create,
      params: {},
      body: { collectionId: at.collectionId },
      status: 400,
      error: issue("body.name", "Invalid input: expected string, received undefined"),
    },
    ...either("a blank name", { name: " " }, 400, issue("body.name", "A name is needed.")),
    ...either(
      "a question's description too long",
      owned({ description: "d".repeat(10_001) }),
      400,
      issue("body.questions.0.description", "A description can be at most 10,000 characters."),
    ),
    ...either(
      "a list of numbers with a word in it",
      {
        parameters: [
          {
            id: "amount",
            name: "Amount",
            slug: "amount",
            type: "number",
            values: { source: "list", options: [{ value: "10" }, { value: "ten" }] },
          },
        ],
      },
      400,
      issue(
        "body.parameters.0.values.options.1.value",
        "“ten” is not a valid choice for Amount. Change the list or remove this filter.",
      ),
    ),
    ...either("a question read before and not there", owned({ revision: 1 }), 404, {
      code: "not-found",
      message: NO_QUESTION,
    }),
    ...either("a question of another dashboard", owned({ id: at.elsewhereId }), 409, {
      code: "conflict",
      message:
        "The dashboard's question “Every order” has an id another question has. Give it a new id, then save again.",
    }),
    ...either(
      "a card of a question that is not there",
      { cards: [{ ...box, id: newId(), kind: "question", questionId: newId() }] },
      403,
      {
        code: "forbidden",
        message: "A card shows a question you do not have access to, or one in the trash.",
      },
    ),
    {
      name: "a first save into a collection in the trash",
      who: "editor",
      route: create,
      params: {},
      body: { ...document, collectionId: at.trashedId },
      status: 409,
      error: {
        code: "conflict",
        message: "That collection is in the trash. Restore it, or choose another collection.",
        details: { collectionId: at.trashedId },
      },
    },
    {
      name: "a save over a revision that is not the latest",
      who: "editor",
      route: save,
      params,
      body: { ...stored, revision: 2 },
      status: 409,
      error: { code: "conflict", message: STALE },
    },
    {
      name: "a preview of a new dashboard whose cards are not a list",
      who: "editor",
      route: runRoutes.newDashboard,
      params: { id: at.collectionId },
      body: mistyped,
      status: 400,
      error: notAList,
    },
    {
      name: "a preview whose cards are not a list",
      who: "editor",
      route: runRoutes.dashboard,
      params,
      body: mistyped,
      status: 400,
      error: notAList,
    },
    ...unfit(
      "a filter that compares otherwise than its SQL variable",
      { operator: "not-equals" },
      sql(),
      variable,
      "The filter “Status” and {{status}} compare differently. Choose the same comparison for both.",
    ),
    ...unfit(
      "a filter of several values on a SQL variable that takes one",
      { multiple: true },
      sql(),
      variable,
      "The filter “Status” can ask for more than one value, and {{status}} takes one. Let the filter take one, or {{status}} several.",
    ),
    ...unfit(
      "a filter of another type than its SQL variable",
      { type: "number" },
      sql(),
      variable,
      "The filter “Status” takes numbers, and {{status}} takes text.",
    ),
    ...unfit(
      "a filter on a variable the SQL does not have",
      {},
      sql(),
      { type: "tag", name: "region" },
      "The filter “Status” is wired to {{region}}, which the card's SQL does not have.",
    ),
    ...unfit(
      "a filter on a step the question does not have",
      {},
      at.question.query,
      { type: "column", stage: 3, column: { type: "column", name: "status" } },
      "The filter “Status” is wired to a column the card's question does not have.",
    ),
    ...unfit(
      "a filter of another type than its column",
      { type: "number" },
      at.question.query,
      { type: "column", stage: 0, column: { type: "column", name: "status" } },
      "The filter “Status” takes numbers, and cannot filter “Status”.",
    ),
    preview("a preview whose filter compares otherwise than the one stored", otherwise),
    {
      name: "a save whose filter compares otherwise than the one stored",
      who: "viewer",
      route: save,
      params,
      body: { ...stored, parameters: [otherwise], revision: 1 },
      status: 403,
      error: preview("", otherwise).error,
    },
  ];
}

/**
 * What a variable of a card's SQL is in a run, null where the part of the
 * SQL that uses it is left out, and the one number the run then answers; or
 * why the run is refused.
 */
export type SqlVariableOutcome = { x: number | null; answer: number } | { refused: string };

/** SQL over rows of its own with one variable, `x`, wired to a filter of numbers. */
export interface SqlVariableCase {
  /** How the SQL uses it. */
  name: string;
  text: string;
  tag: TemplateTag;
  /** The outcome while nothing was given for the filter, with 0 chosen, and once it was cleared. */
  unset: SqlVariableOutcome;
  zero: SqlVariableOutcome;
  cleared: SqlVariableOutcome;
}

/**
 * What a card's SQL gives its variable, in each state of the filter wired
 * to it. The server's tests run each, and the web app's hold to it what its
 * API in memory answers by.
 */
export function sqlVariableCases(): SqlVariableCase[] {
  const x: TemplateTag = { name: "x", kind: "value", type: "number" };
  // Two rows, 2 and 3.
  const matching =
    "SELECT count(*) AS n FROM (SELECT 2 AS id UNION ALL SELECT 3 AS id) AS two [[WHERE id = {{x}}]]";
  const needed = { refused: "x needs a value." };
  const all = { x: null, answer: 2 };
  const none = { x: 0, answer: 0 };
  return [
    {
      name: "in an optional part",
      text: matching,
      tag: { ...x, default: 2 },
      unset: { x: 2, answer: 1 },
      zero: none,
      cleared: all,
    },
    {
      name: "in an optional part, without a default",
      text: matching,
      tag: x,
      unset: all,
      zero: none,
      cleared: all,
    },
    {
      name: "in an optional part, marked required",
      text: matching,
      tag: { ...x, default: 2, required: true },
      unset: { x: 2, answer: 1 },
      zero: none,
      cleared: needed,
    },
    {
      name: "outside any optional part",
      text: "SELECT {{x}} AS n",
      tag: { ...x, default: 2 },
      unset: { x: 2, answer: 2 },
      zero: none,
      cleared: needed,
    },
    {
      name: "outside any optional part, without a default",
      text: "SELECT {{x}} AS n",
      tag: x,
      unset: needed,
      zero: none,
      cleared: needed,
    },
    {
      name: "in an optional part, and named in a comment outside it",
      text: `${matching} -- {{x}}`,
      tag: { ...x, default: 2 },
      unset: { x: 2, answer: 1 },
      zero: none,
      cleared: all,
    },
  ];
}
