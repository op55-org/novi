import { type CardWiring, dashboardRoutes } from "./api/dashboards.ts";
import { AUTO_VISUALIZATION } from "./api/questions.ts";
import { runRoutes } from "./api/runs.ts";
import type { ErrorBody } from "./errors.ts";
import { newId } from "./ids.ts";
import {
  type Parameter,
  type ParameterTarget,
  QUERY_VERSION,
  type Query,
  SQL_LANGUAGE,
  type TemplateTag,
} from "./query.ts";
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
  /** A collection the editor may add to, and the viewer may not see. */
  collectionId: string;
  /** Another, put in the trash. */
  trashedId: string;
  /**
   * A dashboard at revision 1 with the filter `filter` and one card, of the
   * saved question `question`, wired to it by `wire`. The editor may do
   * everything; the viewer may change the dashboard, and see its question,
   * but not query what it reads; the builder may query that, and not write
   * SQL on its data source.
   */
  dashboard: { id: string; name: string; cardId: string };
  question: { id: string; query: Query };
  filter: Parameter & { type: "text" };
  wire: CardWiring;
  /** A question that belongs to another dashboard, named "Its own". */
  elsewhereId: string;
}

export interface RefusedRequest {
  /** What is wrong with it. */
  name: string;
  who: "editor" | "viewer" | "builder";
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
  const { create, save, copy, move, trash, restore } = dashboardRoutes;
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
  const written: Query = {
    type: "native",
    version: QUERY_VERSION,
    language: SQL_LANGUAGE,
    datasourceId: at.question.query.datasourceId,
    text: "select 1 as n",
    tags: [],
  };
  const added = { ...box, y: 4, id: newId(), kind: "question", questionId: newId() };
  const noSql: ErrorBody["error"] = {
    code: "forbidden",
    message:
      "SQL needs access to the whole data source, and permission to write SQL on it. Ask an administrator for access.",
  };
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
    ...either(
      "a filter that must have a value and has none to choose",
      {
        parameters: [
          {
            id: "amount",
            name: "Amount",
            slug: "amount",
            type: "number",
            required: true,
            values: { source: "list", options: [] },
          },
        ],
      },
      400,
      issue(
        "body.parameters.0.values.options",
        "Amount must have a value, and its list has none to choose. Add one to the list, or choose another source for its choices.",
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
      "a question built on another dashboard's",
      owned({
        query: {
          type: "structured",
          version: QUERY_VERSION,
          datasourceId: at.question.query.datasourceId,
          source: { type: "question", questionId: at.elsewhereId },
          stages: [{}],
        },
      }),
      400,
      {
        code: "invalid-request",
        message:
          "“Its own” belongs to a dashboard, and only that dashboard's own questions can be built on it. Build on a question saved in a collection instead.",
        details: { questionId: at.elsewhereId },
      },
    ),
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
      name: "a copy with a blank name",
      who: "editor",
      route: copy,
      params,
      body: { revision: 1, name: " ", collectionId: at.collectionId },
      status: 400,
      error: issue("body.name", "A name is needed."),
    },
    {
      name: "a copy into a collection in the trash",
      who: "editor",
      route: copy,
      params,
      body: { revision: 1, name: "Shop", collectionId: at.trashedId },
      status: 409,
      error: {
        code: "conflict",
        message: "That collection is in the trash. Restore it, or choose another collection.",
        details: { collectionId: at.trashedId },
      },
    },
    {
      name: "a copy into a collection the person may not see",
      who: "viewer",
      route: copy,
      params,
      body: { revision: 1, name: "Shop", collectionId: at.collectionId },
      status: 404,
      error: {
        code: "not-found",
        message: "There is no such collection, or you do not have access to it.",
        details: { collectionId: at.collectionId },
      },
    },
    {
      name: "a move into a collection in the trash",
      who: "editor",
      route: move,
      params,
      body: { revision: 1, collectionId: at.trashedId },
      status: 409,
      error: {
        code: "conflict",
        message: "That collection is in the trash. Restore it, or choose another collection.",
      },
    },
    {
      name: "a restore of a dashboard that is not in the trash",
      who: "editor",
      route: restore,
      params,
      body: { revision: 1 },
      status: 409,
      error: { code: "conflict", message: "This dashboard is not in the trash." },
    },
    ...[
      { name: "a copy", route: copy, body: { name: "Shop", collectionId: at.collectionId } },
      { name: "a move", route: move, body: { collectionId: at.collectionId } },
      { name: "putting it in the trash", route: trash, body: {} },
      { name: "a restore", route: restore, body: {} },
    ].map(
      ({ name, route, body }): RefusedRequest => ({
        name: `${name}, over a revision that is not the latest`,
        who: "editor",
        route,
        params,
        body: { ...body, revision: 2 },
        status: 409,
        error: { code: "conflict", message: STALE },
      }),
    ),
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
    {
      name: "a save with a question in SQL, by someone who may only see the data",
      who: "viewer",
      route: save,
      params,
      body: {
        ...stored,
        cards: [...stored.cards, added],
        questions: [
          {
            id: added.questionId,
            name: "Written",
            description: null,
            query: written,
            visualization: AUTO_VISUALIZATION,
          },
        ],
        revision: 1,
      },
      status: 403,
      error: noSql,
    },
    {
      name: "a preview of a question in SQL, by someone who may only see the data",
      who: "viewer",
      route: runRoutes.dashboard,
      params,
      body: {
        cardIds: [added.id],
        draft: {
          parameters: [at.filter],
          cards: [{ id: added.id, questionId: added.questionId, query: written, wiring: [] }],
        },
      },
      status: 200,
      cardId: added.id,
      error: noSql,
    },
    {
      name: "a run of SQL, by someone who may not write it",
      who: "builder",
      route: runRoutes.adHoc,
      params: {},
      body: { query: written },
      status: 200,
      error: {
        code: "forbidden",
        message:
          "You may build questions on this data source, but not write SQL on it or build on questions written in SQL.",
      },
    },
    {
      name: "the SQL of a question, for someone who may not write it",
      who: "builder",
      route: runRoutes.sql,
      params: {},
      body: { query: at.question.query },
      status: 403,
      error: {
        code: "forbidden",
        message:
          "Seeing a question's SQL needs permission to write SQL on its data source. Ask an administrator for it.",
      },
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
