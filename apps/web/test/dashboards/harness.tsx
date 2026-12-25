import {
  type Card,
  type CardInput,
  type CollectionNode,
  call,
  col,
  type Dashboard,
  type DashboardDocument,
  type DashboardDraftRun,
  type DataAudience,
  type Draft,
  dashboardDocumentSchema,
  dashboardRoutes,
  errorCodeSchema,
  type FieldOrigin,
  type FilterValues,
  idSchema,
  type Me,
  NoviError,
  type OwnedQuestion,
  type Parameter,
  type ParameterValues,
  parameterAsks,
  parameterValuesSchema,
  type Query,
  type Question,
  type ResultColumn,
  type ResultSet,
  type RunEvent,
  type StructuredQuery,
  type TableMetadata,
} from "@novi/core";
import type { FixtureRow, FixtureTarget, WindowsFixture } from "@novi/viz/fixtures";
import { createMemoryHistory } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { onTestFinished, vi } from "vitest";
import { createNoviApp, NoviApp } from "../../src/app/create.tsx";
import { documentOf, draftOf } from "../../src/features/dashboards/document.ts";
import { type Answer, type Call, me, ok, refuse } from "../admin/harness.tsx";
import { type FakeFiles, LIMITS } from "../files.ts";
import { BO, PASSWORD } from "../people.ts";
import { customers, DATASOURCE, datasource, orders } from "../questions/fixtures.tsx";
import { savedListAnswer, tableFieldsAnswer, tableListAnswer } from "../tables.ts";
import { registry } from "../visualization/harness.tsx";
import { readOf, windowAsk, windowStream } from "../windows.ts";
import { partOf, readRequest } from "../wire.ts";
import { DASHBOARD_ID, dashboard } from "./fixtures.ts";

/**
 * The app at a dashboard, over a Novi API held in memory: the real router,
 * shell, and page; runs answered as the server streams them, one line per
 * event; saves checked against the revision as the server does.
 */

const NOW = "2026-12-05T10:00:00.000Z";

/** A column of a result, read from a field of the sample shop. */
export function column(
  name: string,
  displayName: string,
  kind: "breakout" | "aggregation",
  baseType: ResultColumn["baseType"],
  field?: FieldOrigin,
): ResultColumn {
  return {
    name,
    displayName,
    baseType,
    kind,
    role: kind === "breakout" ? "dimension" : "measure",
    encoding: baseType === "string" ? "string" : "f64",
    ...(field ? { field } : {}),
  };
}

/** A result of rows, column by column as the server sends it. */
export function resultOf(columns: ResultColumn[], rows: (string | number)[][]): ResultSet {
  return {
    version: 1,
    runId: `run-${Math.random()}`,
    timeZone: "UTC",
    columns,
    data: columns.map((_, index) => rows.map((row) => row[index] ?? null)) as ResultSet["data"],
    rowCount: rows.length,
    truncated: false,
    durationMs: 3,
    computedAt: "2026-03-02T09:00:00.000Z",
    fromCache: false,
  };
}

const STATUS: FieldOrigin = { schema: null, table: "orders", column: "status" };

/** A saved question of the sample shop. */
export function question(
  id: string,
  name: string,
  query: Question["query"],
  visualization = "auto",
): Question {
  return {
    id,
    name,
    description: null,
    collectionId: "0193b000-0000-7000-8000-000000000002",
    dashboardId: null,
    datasourceId: DATASOURCE,
    query,
    visualization: { type: visualization, settings: {} },
    resultColumns: [],
    revision: 1,
    archived: false,
    createdBy: null,
    updatedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    actions: { rename: true, edit: true, move: true, trash: true, restore: false },
    canEditQuery: true,
    audience: { kind: "everyone" },
  };
}

const ordersSource = { type: "table" as const, schema: null, table: "orders" };

/** Questions of the sample shop, with what each answers. */
export const QUESTIONS = {
  orders: {
    question: question("0193b000-0000-7000-8000-00000000a001", "Orders", {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: ordersSource,
      stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
    } as StructuredQuery),
    answer: (count: number) =>
      resultOf([column("count", "Count", "aggregation", "integer")], [[count]]),
  },
  byStatus: {
    question: question(
      "0193b000-0000-7000-8000-00000000a002",
      "Orders by status",
      {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: ordersSource,
        stages: [
          {
            breakouts: [{ name: "status", expr: col("status") }],
            aggregations: [{ name: "count", expr: call("count", []) }],
          },
        ],
      } as StructuredQuery,
      "bar",
    ),
    answer: () =>
      resultOf(
        [
          column("status", "Status", "breakout", "string", STATUS),
          column("count", "Count", "aggregation", "integer"),
        ],
        [
          ["Paid", 40],
          ["Shipped", 25],
        ],
      ),
  },
  customers: {
    question: question("0193b000-0000-7000-8000-00000000a003", "Customers", {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: null, table: "customers" },
      stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
    } as StructuredQuery),
    answer: () => resultOf([column("count", "Count", "aggregation", "integer")], [[120]]),
  },
} as const;

/** What a card's question looks like on a dashboard, from the question itself. */
export function shownOf(saved: Question): Extract<Card, { kind: "question" }>["question"] {
  return {
    available: true,
    name: saved.name,
    description: saved.description,
    queryType: saved.query.type,
    datasourceId: saved.datasourceId,
    visualization: saved.visualization,
    resultColumns: saved.resultColumns,
    ownedByDashboard: saved.dashboardId !== null,
    audience: saved.audience,
    // The dashboard's own question may be changed by whoever may edit the dashboard.
    canEdit: saved.dashboardId !== null || saved.actions.edit,
    revision: saved.revision,
  };
}

/** One of the dashboard's own questions as the fake stores it: a question with no collection. */
export function ownedQuestion(owned: OwnedQuestion, revision = owned.revision ?? 1): Question {
  return {
    ...question(owned.id, owned.name, owned.query, owned.visualization.type),
    description: owned.description,
    visualization: owned.visualization,
    collectionId: null,
    dashboardId: DASHBOARD_ID,
    revision,
    actions: { rename: false, edit: false, move: false, trash: false, restore: false },
    canEditQuery: false,
  };
}

/** A run the page asked for. */
export interface RunCall {
  cardIds: string[];
  parameters: ParameterValues;
  fresh: boolean;
  /** The draft it carried: the editor's cards as the draft holds them, with its filters. */
  draft?: DashboardDraftRun;
}

/** Something the fake holds back until the test lets it go. */
export class Gate {
  #open = true;
  #waiting: (() => void)[] = [];

  /** Holds back what starts from now on. */
  close(): void {
    this.#open = false;
  }

  /** Lets everything held back go, and what starts later through at once. */
  release(): void {
    this.#open = true;
    for (const resolve of this.#waiting.splice(0)) resolve();
  }

  /** Resolves once the gate is open; rejects when `signal` aborts first. */
  pass(signal?: AbortSignal | null): Promise<void> {
    if (this.#open) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      this.#waiting.push(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      });
    });
  }
}

/** The server's words for a stored filter changed or taken off by someone who may not see every card. */
export const STORED_FILTER_REFUSED =
  "This dashboard has cards you do not have access to, and this filter may apply to them. Ask someone who can see every card to change or remove it; you can add a filter of your own.";

/** The server's words for a save naming the person's draft that another save finished as another dashboard. */
export const DRAFT_SAVED_ALREADY =
  "This draft was saved already, as another dashboard, so nothing was saved now.";

/**
 * Novi's API in memory for a dashboard page. `answer` says what each
 * question answers, given the parameters sent and the card as saved (for a
 * card run as the dashboard's): a result, or an error. Runs and saves can
 * be made to answer late (`runsGate`, `savesGate`), as a slow server does.
 */
/**
 * The rows of a card's question under its filters' values, as the server's
 * run and windows read them: a value wired to a column keeps the rows
 * whose column holds it (one of them, for several), and the reading is
 * bound to the values. A kind of value the fake does not filter by (a
 * range of dates, a tag of SQL) fails the test rather than keep every row.
 */
export function cardRows(
  card: Extract<Card, { kind: "question" }>,
  parameters: ParameterValues,
): FixtureTarget {
  const kept = card.wiring.flatMap((wire) => {
    const value = parameters[wire.parameterId];
    if (value === undefined || value === null) return [];
    const column = wire.target.type === "column" ? wire.target.column : null;
    if (column?.type !== "column" || (typeof value === "object" && !Array.isArray(value))) {
      throw new Error(`The fake keeps no rows by ${JSON.stringify(wire.target)}.`);
    }
    return [{ column: column.name, values: Array.isArray(value) ? value : [value] }];
  });
  return {
    key: JSON.stringify(kept),
    keeps: (row: FixtureRow) =>
      kept.every(({ column, values }) => values.some((value) => value === row[column])),
  };
}

export class FakeDashboardApi {
  /**
   * Who is signed in; null for no one, when every request but the status
   * and signing in is refused as `unauthenticated`, as the server does.
   */
  person: Me | null = me(true);
  /** Who may sign in, each with `PASSWORD`. */
  people: Me[] = [me(true), BO];
  board: Dashboard = dashboard();
  /** One older dashboard, with the cards this person may still read. */
  past: Dashboard | null = null;
  /** How many questions are built on each question, by id; none when absent. */
  dependents = new Map<string, number>();
  /**
   * The collections the person may see, each with who can open it: the
   * dashboard's (shared) and the person's own. A move refuses one the
   * person may not add to, and what moves takes who can open where it goes.
   */
  collections: CollectionNode[] = [
    {
      id: "0193b000-0000-7000-8000-000000000002",
      name: "Shop",
      parentId: null,
      personalOwnerId: null,
      canEdit: true,
      hasChildren: false,
      audience: { kind: "everyone" },
    },
  ];
  questions = new Map<string, Question>(
    Object.values(QUESTIONS).map((entry) => [entry.question.id, entry.question]),
  );
  /**
   * Who of those who can open the dashboard in a collection (by id) can
   * see the data of its cards, as the server would decide it from data
   * grants, which the fake does not keep; absent where everyone can.
   */
  dataSeen = new Map<string, DataAudience>();
  /** The names of people other than the person, by id, whose own items questions may be in. */
  names = new Map<string, string>();
  /** Whether a person (by id) can open a collection (by id); by default, one everyone can. */
  opens: (personId: string, collectionId: string) => boolean = (_person, collectionId) =>
    this.collections.find((node) => node.id === collectionId)?.audience.kind === "everyone";
  /** The questions the person opened recently; none, as on a new installation. */
  opened = new Set<string>();
  answer: (
    questionId: string,
    parameters: ParameterValues,
    card?: Extract<Card, { kind: "question" }>,
    /** The filters the run is with: the dashboard's as saved, or the draft's. */
    filters?: readonly Parameter[],
  ) => ResultSet | { code: string; message: string } = (questionId) => {
    const found = Object.values(QUESTIONS).find((entry) => entry.question.id === questionId);
    return found
      ? found.answer(1)
      : {
          code: "not-found",
          message: "There is no such question, or you do not have access to it.",
        };
  };
  /** The values each filter offers, by parameter id. */
  filterValues = new Map<string, FilterValues>();
  /** Set to make the next save find someone else's save first. */
  theirs: Dashboard | null = null;
  /** Answers the dashboard itself with this instead, when set. */
  refuseDashboard: Answer | null = null;
  /** Answers every search with this instead, when set. */
  refuseSearch: Answer | null = null;
  /** Answers every read of a question with this instead, when set. */
  refuseQuestionReads: Answer | null = null;
  /**
   * Makes the dashboard's run fail as a whole, as a server does: the request
   * never reaches it, or the stream ends before it answers every card.
   */
  runsFail: "unreachable" | "ends early" | null = null;
  /** Closed: runs answer once it is released. */
  runsGate = new Gate();
  /** Closed: saves answer once it is released. */
  savesGate = new Gate();
  /** Closed: reads of the dashboard answer once it is released. */
  readsGate = new Gate();
  /** Closed: reads of a question answer once it is released. */
  questionReadsGate = new Gate();
  readonly inputs = new Map<string, { gate: Gate; failure: Answer | null }>();
  /** The data source's tables, as the person may see them. */
  tables: TableMetadata[] = [orders, customers];
  /** Closed: reads of tables with their fields answer once it is released. */
  fieldReadsGate = new Gate();
  /** Answers every read of tables with their fields with this instead, when set. */
  refuseFieldReads: Answer | null = null;
  /** Set to make a search's first part hold nothing, with more to come. */
  searchEmptyFirst = false;
  runs: RunCall[] = [];
  /**
   * The rows a card's table that reads on reads a window at a time, by
   * card id; a card without is answered as a server whose engine cannot
   * window (`unsupported`).
   */
  windows = new Map<string, WindowsFixture>();
  /** Every card window asked for, the refused ones included. */
  windowCalls: { cardId: string; body: Record<string, unknown> | undefined }[] = [];
  questionRuns: string[] = [];
  /** Closed: a card's file sends its headings, and the rest once it is released. */
  filesGate = new Gate();
  /** The files a card's download answers with, and how each ended; null for a server that gives none. */
  files: FakeFiles | null = null;
  /** The queries run as composed: a card whose question the dashboard's draft made or changed. */
  queryRuns: Query[] = [];
  /**
   * The filters (by id) the person may not wire anew: a draft's run fails
   * a card with a wire to one that is not the saved card's own, naming
   * the filter, as the server refuses a wire the person may not make.
   */
  unwirable = new Set<string>();
  /** What a composed query answers. */
  answerQuery: (query: Query) => ResultSet = () => QUESTIONS.orders.answer(1);
  saves: DashboardDocument[] = [];
  /** The agent's draft each save named (`draftId`), or null, in the order of `saves`. */
  savedDrafts: (string | null)[] = [];
  /**
   * The person's drafts from agents, by id, as `GET /api/v1/drafts/:id`
   * answers them: one saved is done, and answers as none, as the server
   * does.
   */
  drafts = new Map<string, Draft>();
  /**
   * The drafts a save finished, by id: the dashboard it was saved as, and
   * whether the person may see that dashboard. A save naming one finished
   * as another dashboard is refused, as the server refuses it, naming that
   * dashboard only where the person may see it; the same dashboard's save
   * (a retry) is taken.
   */
  finishedDrafts = new Map<string, { id: string; seen: boolean }>();
  calls: Call[] = [];

  callsTo(method: string, path: RegExp): Call[] {
    return this.calls.filter((entry) => entry.method === method && path.test(entry.path));
  }

  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = readRequest(input, init);
    if (request instanceof Response) return request;
    const { url, method, body } = request;
    this.calls.push({ method, path: url.pathname + url.search, body });
    const route = `${method} ${url.pathname}`;

    const signal = init?.signal ?? null;
    const open =
      route === "GET /api/v1/auth/status" ||
      route === "POST /api/v1/auth/sign-in" ||
      route === "POST /api/v1/auth/sign-out";
    if (this.person === null && !open) {
      return new Response(
        JSON.stringify({ error: { code: "unauthenticated", message: "Sign in to continue." } }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }
    const dashboardRun = /^POST \/api\/v1\/dashboards\/([^/]+)\/run$/.exec(route);
    if (dashboardRun) return this.streamCards(body ?? {}, signal);
    const cardWindow = /^POST \/api\/v1\/dashboards\/([^/]+)\/cards\/([^/]+)\/window$/.exec(route);
    if (cardWindow?.[1] && cardWindow[2]) {
      const [dashboardId, cardId] = [cardWindow[1], cardWindow[2]];
      this.windowCalls.push({ cardId, body });
      // As the server: the card as the dashboard saved it, at the revisions the page read.
      return windowStream(async () => {
        const card = this.board.cards.find((each) => each.id === cardId);
        if (dashboardId !== this.board.id || card?.kind !== "question") {
          throw new NoviError(
            "not-found",
            "There is no such card, or you do not have access to it.",
          );
        }
        // Saved again since: out of date, as an expired reading is.
        if (body?.revision !== this.board.revision) {
          throw new NoviError(
            "conflict",
            "This dashboard changed since you opened it. Refresh the table to read it as it is now.",
            { details: { reading: "expired" } },
          );
        }
        if (body?.questionRevision !== this.questions.get(card.questionId)?.revision) {
          throw new NoviError(
            "conflict",
            "This card's question changed since you opened it. Refresh the table to read it as it is now.",
            { details: { reading: "expired" } },
          );
        }
        // The card under the filters' values its answer ran with: what its run refuses for them,
        // its windows refuse alike, and its rows are those the values keep, in readings bound to them.
        const parameters = parameterValuesSchema.parse(body?.parameters ?? {});
        const answered = this.answer(card.questionId, parameters, card, this.board.parameters);
        if ("code" in answered) {
          throw new NoviError(errorCodeSchema.parse(answered.code), answered.message);
        }
        const fixture = this.windows.get(cardId);
        if (fixture === undefined) {
          throw new NoviError("unsupported", "This data source's engine cannot read a table on.");
        }
        return readOf(fixture, windowAsk(body), signal, cardRows(card, parameters));
      }, signal);
    }
    const cardFile = /^POST \/api\/v1\/dashboards\/([^/]+)\/cards\/([^/]+)\/download$/.exec(route);
    if (cardFile && this.files) {
      const card = this.board.cards.find((each) => each.id === cardFile[2]);
      const question = card?.kind === "question" && card.question.available ? card : null;
      // As the server: the card as the dashboard saved it, at the revisions the page read.
      const refused =
        cardFile[1] !== this.board.id || question === null
          ? refuse(404, "not-found", "There is no such question card on this dashboard.")
          : body?.revision !== this.board.revision
            ? refuse(
                409,
                "conflict",
                "This dashboard changed since you opened it. Reload it to download what it shows now.",
              )
            : body?.questionRevision !== this.questions.get(question.questionId)?.revision
              ? refuse(
                  409,
                  "conflict",
                  "This card's question changed since you opened the dashboard. Reload it to download what it shows now.",
                )
              : null;
      if (refused !== null || question === null) {
        return new Response(JSON.stringify(refused?.body), {
          status: refused?.status ?? 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const title = question.overrides.title ?? this.questions.get(question.questionId)?.name;
      const extension = body?.format === "jsonl" ? "jsonl" : "csv";
      return this.files.answer(`${title}.${extension}`, this.person, signal);
    }
    const questionRun = /^POST \/api\/v1\/questions\/([^/]+)\/run$/.exec(route);
    if (questionRun?.[1]) {
      const id = questionRun[1];
      this.questionRuns.push(id);
      return stream(() => [this.event(id, undefined, {})], this.runsGate, signal);
    }
    if (route === "POST /api/v1/queries/run") {
      const query = body?.query as Query;
      this.queryRuns.push(query);
      return stream(
        () => [{ type: "result", result: this.answerQuery(query) }, { type: "done" }],
        this.runsGate,
        signal,
      );
    }
    if (route === `PUT /api/v1/dashboards/${DASHBOARD_ID}`) await this.savesGate.pass(signal);
    if (route === `GET /api/v1/dashboards/${DASHBOARD_ID}`) await this.readsGate.pass(signal);
    if (/^GET \/api\/v1\/questions\/[^/]+$/.test(route)) {
      await this.questionReadsGate.pass(signal);
      await this.inputs.get(url.pathname.split("/").at(-1) ?? "")?.gate.pass(signal);
    }
    if (route === `POST /api/v1/datasources/${DATASOURCE}/tables/fields`) {
      await this.fieldReadsGate.pass(signal);
    }
    const answer = this.route(method, url, route, body ?? {});
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  });

  private event(
    questionId: string,
    key: string | undefined,
    parameters: ParameterValues,
    card?: Extract<Card, { kind: "question" }>,
    filters: readonly Parameter[] = this.board.parameters,
  ): RunEvent {
    const answered = this.answer(questionId, parameters, card, filters);
    if ("code" in answered) return { type: "error", ...(key ? { key } : {}), error: answered };
    // A saved question's answer says which revision of it ran, as the server's does.
    const revision = this.questions.get(questionId)?.revision;
    return {
      type: "result",
      ...(key ? { key } : {}),
      result: answered,
      ...(revision === undefined ? {} : { revision }),
    };
  }

  private streamCards(body: Record<string, unknown>, signal: AbortSignal | null): Response {
    const cardIds = Array.isArray(body.cardIds) ? body.cardIds.map(String) : [];
    const parameters = (body.parameters ?? {}) as ParameterValues;
    const draft = body.draft as DashboardDraftRun | undefined;
    this.runs.push({
      cardIds,
      parameters,
      fresh: body.fresh === true,
      ...(draft ? { draft } : {}),
    });
    if (this.runsFail === "unreachable") throw new TypeError("Failed to fetch");
    if (this.runsFail === "ends early") return stream(() => [], this.runsGate, signal);
    if (draft) return this.streamDraft(cardIds, parameters, draft, signal);
    // The cards are answered as the board is when the answer is written.
    const events = (): RunEvent[] => {
      const list: RunEvent[] = [];
      for (const id of cardIds) {
        const card = this.board.cards.find((each) => each.id === id);
        if (card?.kind !== "question") {
          list.push({
            type: "error",
            key: id,
            error: { code: "not-found", message: "No such card." },
          });
          continue;
        }
        list.push(this.event(card.questionId, id, parameters, card));
      }
      list.push({ type: "done" });
      return list;
    };
    return stream(events, this.runsGate, signal, [{ type: "heartbeat", state: "running" }]);
  }

  /**
   * A run of the editor's draft, refused as the server refuses it: whole,
   * for someone who may not save the dashboard or a value for a filter
   * the draft does not have; a card alone, for a wire to a filter the
   * draft does not have, or a wire that is not the saved card's own to a
   * filter in `unwirable`. A card runs its question, or the draft's query
   * of it (recorded in `queryRuns`).
   */
  private streamDraft(
    cardIds: string[],
    values: ParameterValues,
    draft: DashboardDraftRun,
    signal: AbortSignal | null,
  ): Response {
    const whole = (
      code: string,
      message: string,
      details?: { parameterId: string },
    ): RunEvent[] => [
      { type: "error", error: { code, message, ...(details ? { details } : {}) } },
      { type: "done" },
    ];
    const filters = new Map(draft.parameters.map((each) => [each.id, each]));
    for (const id of cardIds) {
      const query = draft.cards.find((each) => each.id === id)?.query;
      if (query) this.queryRuns.push(query);
    }
    const events = (): RunEvent[] => {
      if (!this.board.actions.edit) {
        return whole(
          "forbidden",
          "You can see this dashboard but not change it. Ask an administrator for edit access.",
        );
      }
      const kept = this.storedFilterRefused(draft.parameters);
      if (kept !== null) {
        return whole("forbidden", STORED_FILTER_REFUSED, { parameterId: kept });
      }
      const unknown = Object.keys(values).find((id) => !filters.has(id));
      if (unknown !== undefined) {
        return whole("invalid-request", `This dashboard has no filter "${unknown}".`);
      }
      const list: RunEvent[] = [];
      for (const id of cardIds) {
        const card = draft.cards.find((each) => each.id === id);
        if (!card) {
          list.push({
            type: "error",
            key: id,
            error: {
              code: "not-found",
              message: "There is no such question card on this dashboard.",
            },
          });
          continue;
        }
        const saved = this.board.cards.find((each) => each.id === id);
        const own = (wire: (typeof card.wiring)[number]) =>
          saved?.kind === "question" &&
          saved.questionId === card.questionId &&
          saved.wiring.some(
            (each) =>
              each.parameterId === wire.parameterId &&
              JSON.stringify(each.target) === JSON.stringify(wire.target),
          ) &&
          this.board.parameters.find((each) => each.id === wire.parameterId)?.type ===
            filters.get(wire.parameterId)?.type;
        const stray = card.wiring.find((wire) => !filters.has(wire.parameterId));
        const refused = card.wiring.find(
          (wire) => this.unwirable.has(wire.parameterId) && !own(wire),
        );
        if (stray || refused) {
          const name = filters.get(refused?.parameterId ?? "")?.name ?? "";
          list.push({
            type: "error",
            key: id,
            error: stray
              ? {
                  code: "invalid-request",
                  message: "A card is wired to a filter the dashboard does not have.",
                }
              : {
                  code: "forbidden",
                  message: `You may not filter this card by “${name}”: that needs permission to query what its question reads. Ask an administrator for it.`,
                  details: { parameterId: refused?.parameterId ?? "" },
                },
          });
          continue;
        }
        if (card.query) {
          list.push({ type: "result", key: id, result: this.answerQuery(card.query) });
          continue;
        }
        const shown: Extract<Card, { kind: "question" }> | undefined =
          saved?.kind === "question"
            ? { ...saved, questionId: card.questionId, wiring: card.wiring }
            : undefined;
        list.push(this.event(card.questionId, id, values, shown, draft.parameters));
      }
      list.push({ type: "done" });
      return list;
    };
    return stream(events, this.runsGate, signal, [{ type: "heartbeat", state: "running" }]);
  }

  /**
   * A dashboard move's account, as the server gives it: whether the move
   * may be made and why not, in the move's words; who can open the
   * destination where the person may see it, and who of them can see the
   * data of its cards (`dataSeen`); whose own items it is in, where someone
   * else's; and the questions its cards show that are in someone's own
   * items, each offered checked only where it is the person's own, with
   * whether its owner can open the destination (`opens`) and whether the
   * person may move it.
   */
  private previewMove(to: string): Answer {
    const node = this.collections.find((each) => each.id === to);
    const me = this.person?.user.id ?? null;
    const refusal = !this.board.actions.move
      ? "You can see this dashboard but not change it. Ask an administrator for edit access."
      : !node
        ? "There is no such collection, or you do not have access to it."
        : !node.canEdit
          ? "You can see this collection but not change it. Ask an administrator for edit access."
          : null;
    const nameOf = (id: string) =>
      id === me ? (this.person?.user.name ?? "") : (this.names.get(id) ?? "Someone");
    const shown = new Set(
      this.board.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
    );
    const questions = [...shown]
      .flatMap((id) => {
        const question = this.questions.get(id);
        const ownerId = this.collections.find(
          (each) => each.id === question?.collectionId,
        )?.personalOwnerId;
        if (!question || !ownerId) return [];
        return [
          {
            id: question.id,
            name: question.name,
            revision: question.revision,
            owner: { id: ownerId, name: nameOf(ownerId) },
            offered: ownerId === me,
            ownerCanOpen: ownerId === me || this.opens(ownerId, to),
            allowed: refusal === null && question.actions.move,
          },
        ];
      })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const boardOwner = this.collections.find(
      (each) => each.id === this.board.collectionId,
    )?.personalOwnerId;
    return ok({
      allowed: refusal === null,
      refusal,
      destination: {
        id: to,
        theirOwn: node !== undefined && node.personalOwnerId === me,
        audience: node ? node.audience : null,
      },
      data: node ? (this.dataSeen.get(to) ?? null) : null,
      owner:
        boardOwner && boardOwner !== me
          ? { id: boardOwner, name: nameOf(boardOwner), canOpen: this.opens(boardOwner, to) }
          : null,
      questions,
    });
  }

  private route(method: string, url: URL, route: string, body: Record<string, unknown>): Answer {
    if (route === "GET /api/v1/auth/status") {
      return ok({
        setupRequired: false,
        signedIn: this.person !== null,
        siteName: "Novi",
        methods: [{ id: "password", name: "Email and password", shape: "credentials" }],
      });
    }
    if (route === "POST /api/v1/auth/sign-in") {
      const person = this.people.find((each) => each.user.email === body.email);
      if (!person || body.password !== PASSWORD) {
        return refuse(401, "invalid-credentials", "That email and password do not match.");
      }
      this.person = person;
      return ok(person);
    }
    if (route === "POST /api/v1/auth/sign-out") {
      this.person = null;
      return ok({ ok: true });
    }
    if (route === "GET /api/v1/me" && this.person) return ok(this.person);
    if (route === "GET /api/v1/datasources") return ok({ datasources: [datasource] });
    if (route === `GET /api/v1/datasources/${DATASOURCE}/questions`) {
      return savedListAnswer(datasource, this.tables, this.questions, {
        method,
        path: url.pathname,
        query: url.searchParams,
        body,
      });
    }
    if (route === `GET /api/v1/datasources/${DATASOURCE}/table-list`) {
      return tableListAnswer(this.tables, {
        method,
        path: url.pathname,
        query: url.searchParams,
        body,
      });
    }
    if (route === `POST /api/v1/datasources/${DATASOURCE}/tables/fields`) {
      if (this.refuseFieldReads) return this.refuseFieldReads;
      return tableFieldsAnswer(this.tables, body);
    }
    const ended = /^GET \/api\/v1\/downloads\/([^/]+)$/.exec(route)?.[1];
    if (ended !== undefined && this.files) return this.files.outcome(ended, this.person);
    if (route === "GET /api/v1/settings") {
      return ok({
        siteName: "Novi",
        reportTimeZone: "UTC",
        weekStart: 1,
        runsKeptDays: 90,
        auditKeptDays: 730,
        baseMap: null,
        revision: 0,
        limits: { ...LIMITS, downloadRows: this.files?.limit ?? LIMITS.downloadRows },
      });
    }
    if (route === "GET /api/v1/search" && this.refuseSearch) return this.refuseSearch;
    if (route === "GET /api/v1/recents" || route === "GET /api/v1/search") {
      const search = url.searchParams.get("q")?.toLowerCase() ?? "";
      const recent = route === "GET /api/v1/recents";
      const items = [...this.questions.values()]
        .filter((each) =>
          recent ? this.opened.has(each.id) : each.name.toLowerCase().includes(search),
        )
        // The most recently changed first, as the server lists them; ties by id.
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
        .map((each) => ({
          type: "question",
          id: each.id,
          name: each.name,
          description: null,
          collectionId: each.collectionId,
          dashboardId: null,
          display: each.visualization.type,
          archived: false,
          updatedAt: NOW,
          revision: each.revision,
          actions: each.actions,
        }));
      if (recent) return ok({ items });
      const part = partOf(items, url.searchParams, undefined, {
        emptyFirst: this.searchEmptyFirst,
      });
      return part
        ? ok(part)
        : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
    }
    const dependents = /^GET \/api\/v1\/questions\/([^/]+)\/dependents$/.exec(route);
    if (dependents?.[1]) {
      // As the server: told only to someone who may put it in the trash (a dashboard's own
      // question, by editing its dashboard) or change its query.
      const found = this.questions.get(dependents[1]);
      if (!found) {
        return refuse(
          404,
          "not-found",
          "There is no such question, or you do not have access to it.",
        );
      }
      const trashes =
        found.dashboardId === this.board.id ? this.board.actions.edit : found.actions.trash;
      if (!trashes && !found.canEditQuery) {
        return refuse(
          403,
          "forbidden",
          "Only someone who may put this question in the trash or change its query is told what is built on it.",
        );
      }
      return ok({ count: this.dependents.get(found.id) ?? 0 });
    }
    const questionGet = /^GET \/api\/v1\/questions\/([^/]+)$/.exec(route);
    if (questionGet?.[1]) {
      const failure = this.inputs.get(questionGet[1])?.failure;
      if (failure) return failure;
      if (this.refuseQuestionReads) return this.refuseQuestionReads;
      const found = this.questions.get(questionGet[1]);
      return found
        ? ok(found)
        : refuse(404, "not-found", "There is no such question, or you do not have access to it.");
    }
    const values = /^POST \/api\/v1\/dashboards\/[^/]+\/parameters\/([^/]+)\/values$/.exec(route);
    if (values?.[1]) {
      const list = this.filterValues.get(values[1]);
      if (!list) return refuse(404, "not-found", "No values for that filter.");
      const search = typeof body.search === "string" ? body.search.toLowerCase() : "";
      return ok({
        ...list,
        values: list.values.filter((entry) => String(entry.value).toLowerCase().includes(search)),
      });
    }
    const history = `GET /api/v1/history/dashboard/${DASHBOARD_ID}`;
    const restore = `POST /api/v1/dashboards/${DASHBOARD_ID}/restore-version`;
    if (route === history || route.startsWith(`${history}/`) || route === restore) {
      if (this.refuseDashboard) return this.refuseDashboard;
      const stamp = (board: Dashboard) => ({
        revision: board.revision,
        by: board.updatedBy,
        at: board.updatedAt,
        restoredFrom: null,
      });
      const past = this.past;
      if (route === history) {
        if (url.searchParams.has("cursor"))
          return refuse(400, "invalid-request", "The cursor is not valid.");
        return ok({
          entries: [this.board, ...(past ? [past] : [])].map((board) => ({
            ...stamp(board),
            available: true,
            changes: [],
            query: null,
          })),
          nextCursor: null,
        });
      }
      const version = route === restore ? body.version : Number(url.pathname.split("/").at(-1));
      if (!past || version !== past.revision)
        return refuse(404, "not-found", "This version is no longer available.");
      const { name, description, parameters, tabs, cards, questions } = past;
      const canRestore = this.board.actions.edit;
      const draft = { name, description, parameters, tabs, cards, questions };
      for (const card of cards) {
        if (card.kind !== "question") continue;
        const stored = this.questions.get(card.questionId);
        if (!stored || (stored.archived && !questions.some((q) => q.id === stored.id)))
          return refuse(404, "not-found", "There is no such question.");
      }
      if (route !== restore)
        return ok({ ...stamp(past), kind: "dashboard", canRestore, dashboard: draft });
      if (!canRestore) return refuse(403, "forbidden", "You cannot change this dashboard.");
      if (body.revision !== this.board.revision)
        return refuse(409, "conflict", "Someone saved this dashboard after you opened it.");
      const parsed = dashboardDocumentSchema.safeParse(
        documentOf(draftOf(draft), this.board.revision),
      );
      if (!parsed.success) return refuse(400, "invalid-request", "Check the dashboard settings.");
      return this.save(parsed.data);
    }
    if (route === `GET /api/v1/dashboards/${DASHBOARD_ID}`) {
      return this.refuseDashboard ?? ok(this.board);
    }
    if (route === "GET /api/v1/collections") {
      return ok({
        collections: this.collections,
        canAddShared: this.collections.some(
          (node) => node.canEdit && node.personalOwnerId === null,
        ),
      });
    }
    const collectionGet = /^GET \/api\/v1\/collections\/([^/]+)$/.exec(route);
    if (collectionGet?.[1]) {
      const node = this.collections.find((each) => each.id === collectionGet[1]);
      if (!node) {
        return refuse(
          404,
          "not-found",
          "There is no such collection, or you do not have access to it.",
        );
      }
      return ok({
        id: node.id,
        name: node.name,
        description: null,
        parentId: node.parentId,
        personalOwnerId: node.personalOwnerId,
        path: [],
        archived: false,
        revision: 1,
        actions: {
          rename: node.canEdit,
          edit: node.canEdit,
          move: false,
          trash: false,
          restore: false,
        },
        audience: node.audience,
      });
    }
    const questionMove = /^POST \/api\/v1\/questions\/([^/]+)\/move$/.exec(route);
    if (questionMove?.[1]) {
      const found = this.questions.get(questionMove[1]);
      if (!found) {
        return refuse(
          404,
          "not-found",
          "There is no such question, or you do not have access to it.",
        );
      }
      if (body.revision !== found.revision) {
        return refuse(409, "conflict", "Someone changed this question since you opened it.");
      }
      const to = this.collections.find((node) => node.id === body.collectionId);
      if (!to?.canEdit) {
        return refuse(
          403,
          "forbidden",
          "You can see this collection but not change it. Ask an administrator for edit access.",
        );
      }
      const moved = {
        ...found,
        collectionId: to.id,
        audience: to.audience,
        revision: found.revision + 1,
      };
      this.questions.set(moved.id, moved);
      this.board = {
        ...this.board,
        cards: this.board.cards.map((card) =>
          card.kind === "question" && card.questionId === moved.id
            ? { ...card, question: shownOf(moved) }
            : card,
        ),
      };
      return ok(moved);
    }
    if (route === `GET /api/v1/dashboards/${DASHBOARD_ID}/move-preview`) {
      return this.previewMove(url.searchParams.get("to") ?? "");
    }
    if (route === `POST /api/v1/dashboards/${DASHBOARD_ID}/move`) {
      if (body.revision !== this.board.revision) {
        return refuse(409, "conflict", "Someone changed this dashboard since you opened it.");
      }
      const to = this.collections.find((node) => node.id === body.collectionId);
      if (!to?.canEdit) {
        return refuse(
          403,
          "forbidden",
          "You can see this collection but not change it. Ask an administrator for edit access.",
        );
      }
      // The questions named with it move in the same change: every one, or none of them.
      const along = (body.questions ?? []) as { id: string; revision: number }[];
      const shown = new Set(
        this.board.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
      );
      for (const named of along) {
        const found = this.questions.get(named.id);
        if (!found) {
          return refuse(
            404,
            "not-found",
            "There is no such question, or you do not have access to it.",
          );
        }
        if (!shown.has(named.id)) {
          return refuse(
            400,
            "invalid-request",
            "A question named to move with the dashboard is not on one of its cards.",
          );
        }
        if (named.revision !== found.revision) {
          return refuse(409, "conflict", "Someone changed this question since you opened it.");
        }
      }
      for (const named of along) {
        const found = this.questions.get(named.id);
        if (!found) continue;
        const moved = {
          ...found,
          collectionId: to.id,
          audience: to.audience,
          revision: found.revision + 1,
        };
        this.questions.set(moved.id, moved);
        this.board = {
          ...this.board,
          cards: this.board.cards.map((card) =>
            card.kind === "question" && card.questionId === moved.id
              ? { ...card, question: shownOf(moved) }
              : card,
          ),
        };
      }
      this.board = {
        ...this.board,
        collectionId: to.id,
        audience: to.audience,
        revision: this.board.revision + 1,
      };
      return ok(this.board);
    }
    const draft = /^GET \/api\/v1\/drafts\/([^/]+)$/.exec(route);
    if (draft?.[1]) {
      const found = this.drafts.get(draft[1]);
      return found
        ? ok(found)
        : refuse(404, "not-found", "There is no such draft, or it has expired.");
    }
    if (route === "POST /api/v1/dashboards") {
      // The new dashboard takes the place of the one the fake keeps, empty, at its first revision.
      const parsed = dashboardRoutes.create.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
      this.board = dashboard({
        name: parsed.data.name,
        description: parsed.data.description ?? null,
        collectionId: parsed.data.collectionId,
      });
      return ok(this.board);
    }
    if (route === `PUT /api/v1/dashboards/${DASHBOARD_ID}`) {
      const { draftId, ...document } = body;
      if (draftId !== undefined && !idSchema.safeParse(draftId).success) {
        return refuse(400, "invalid-request", "The request is not valid: draftId (body).");
      }
      const finished = typeof draftId === "string" ? this.finishedDrafts.get(draftId) : undefined;
      if (finished !== undefined && finished.id !== DASHBOARD_ID) {
        this.saves.push(document as unknown as DashboardDocument);
        this.savedDrafts.push(draftId as string);
        return refuse(409, "conflict", DRAFT_SAVED_ALREADY, {
          draftSaved: true,
          ...(finished.seen ? { savedAs: { kind: "dashboard", id: finished.id } } : {}),
        });
      }
      const answer = this.save(document as unknown as DashboardDocument);
      this.savedDrafts.push(typeof draftId === "string" ? draftId : null);
      // As the server: the save finishes the person's own draft it names.
      if (answer.status === 200 && typeof draftId === "string" && this.drafts.delete(draftId)) {
        this.finishedDrafts.set(draftId, { id: DASHBOARD_ID, seen: true });
      }
      return answer;
    }
    void method;
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }

  /**
   * The stored filter a save or a draft's run of `parameters` would change
   * in what it asks, or take off, where the person may not see every card
   * (one whose question is unavailable to them, without a reason they may
   * be told): its id, as the server names it; null when there is none.
   */
  private storedFilterRefused(parameters: readonly Parameter[]): string | null {
    const seesEveryCard = this.board.cards.every(
      (card) =>
        card.kind !== "question" || card.question.available || card.question.message !== undefined,
    );
    if (seesEveryCard) return null;
    const given = new Map(parameters.map((each) => [each.id, each]));
    for (const stored of this.board.parameters) {
      const kept = given.get(stored.id);
      if (kept === undefined || parameterAsks(kept) !== parameterAsks(stored)) return stored.id;
    }
    return null;
  }

  private save(document: DashboardDocument): Answer {
    this.saves.push(document);
    if (this.theirs) {
      this.board = this.theirs;
      this.theirs = null;
    }
    if (document.revision !== this.board.revision) {
      return refuse(409, "conflict", "Someone saved this dashboard after you opened it.");
    }
    const kept = this.storedFilterRefused(document.parameters);
    if (kept !== null) {
      return refuse(403, "forbidden", STORED_FILTER_REFUSED, { parameterId: kept });
    }
    // The dashboard's own questions, as the server makes and changes them with the save.
    const shownIds = new Set(
      document.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
    );
    const owned = new Map<string, Question>();
    for (const input of document.questions ?? []) {
      if (!shownIds.has(input.id)) {
        return refuse(422, "invalid-request", `No card shows the question “${input.name}”.`);
      }
      const stored = this.questions.get(input.id);
      if (stored && stored.dashboardId !== DASHBOARD_ID) {
        return refuse(422, "invalid-request", "That question is not the dashboard's own.");
      }
      if (!stored) {
        if (input.revision !== undefined) {
          return refuse(409, "conflict", `The question “${input.name}” is no longer here.`);
        }
        owned.set(input.id, ownedQuestion(input, 1));
        continue;
      }
      const same =
        !stored.archived &&
        stored.name === input.name &&
        stored.description === input.description &&
        JSON.stringify(stored.query) === JSON.stringify(input.query) &&
        JSON.stringify(stored.visualization) === JSON.stringify(input.visualization);
      if (same) continue;
      // Nothing changes a question in the trash, so one coming back takes what is sent.
      if (!stored.archived && input.revision !== stored.revision) {
        return refuse(409, "conflict", `Someone changed the question “${input.name}”.`);
      }
      owned.set(input.id, ownedQuestion(input, stored.revision + 1));
    }
    for (const [id, changed] of owned) this.questions.set(id, changed);
    // Its own questions no card shows any longer go to the trash.
    for (const card of this.board.cards) {
      if (card.kind !== "question" || shownIds.has(card.questionId)) continue;
      const stored = this.questions.get(card.questionId);
      if (stored?.dashboardId === DASHBOARD_ID) {
        this.questions.set(stored.id, { ...stored, archived: true, revision: stored.revision + 1 });
      }
    }
    const cards = document.cards.map((card: CardInput): Card => {
      if (card.kind !== "question") return card;
      const known = this.questions.get(card.questionId);
      return {
        ...card,
        question: known ? shownOf(known) : { available: false },
        overrides: card.overrides ?? {},
        wiring: card.wiring ?? [],
      };
    });
    this.board = {
      ...this.board,
      name: document.name,
      description: document.description,
      parameters: document.parameters,
      tabs: document.tabs,
      cards,
      questions: [...shownIds].flatMap((id) => {
        const stored = this.questions.get(id);
        if (stored?.dashboardId !== DASHBOARD_ID || stored.archived) return [];
        return [
          {
            id: stored.id,
            name: stored.name,
            description: stored.description,
            query: stored.query,
            visualization: stored.visualization,
            revision: stored.revision,
          },
        ];
      }),
      revision: this.board.revision + 1,
    };
    return ok(this.board);
  }
}

/**
 * A stream of JSON lines, as a run answers: `first` at once, then the rest
 * once `gate` lets them through. Closing the connection ends it, as the
 * server's does.
 */
export function stream(
  events: () => RunEvent[],
  gate: Gate,
  signal: AbortSignal | null,
  first: RunEvent[] = [],
): Response {
  const encoder = new TextEncoder();
  const line = (event: RunEvent) => encoder.encode(`${JSON.stringify(event)}\n`);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const event of first) controller.enqueue(line(event));
      try {
        await gate.pass(signal);
      } catch (error) {
        controller.error(error);
        return;
      }
      for (const event of events()) controller.enqueue(line(event));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } });
}

/**
 * Opens the app at `path` over `api`. Every card counts as in view, unless
 * the test gives the page its own `IntersectionObserver`.
 */
export function openDashboard(
  api: FakeDashboardApi,
  path = `/dashboard/${DASHBOARD_ID}`,
  intersectionObserver: unknown = undefined,
  /** `reload` keeps what the tab's session storage holds, as a reload of the page does. */
  options: { reload?: boolean } = {},
) {
  vi.stubGlobal("fetch", api.fetch);
  vi.stubGlobal("IntersectionObserver", intersectionObserver);
  // An edit kept while a question was built for the dashboard belongs to that test alone.
  if (!options.reload) sessionStorage.clear();
  const app = createNoviApp({
    history: createMemoryHistory({ initialEntries: [path] }),
    retry: false,
    visualizations: registry,
  });
  onTestFinished(() => app.close());
  const view = render(<NoviApp app={app} />);
  const router = app.router();
  const queryClient = app.queryClient();
  return { ...view, router, queryClient, keep: app.keep() };
}

/** The tables each read of tables with their fields asked for, by name, in the order sent. */
export function tableReads(api: FakeDashboardApi): string[][] {
  return api.callsTo("POST", /^\/api\/v1\/datasources\/[^/]+\/tables\/fields$/).map((call) => {
    const names = Array.isArray(call.body?.tables) ? call.body.tables : [];
    return names.map((name: { name?: unknown }) => String(name.name));
  });
}

/**
 * How the cards' questions' tables are read: the table they read, then the
 * one its key leads to, each round one request for every card.
 */
export const READ_IN_ROUNDS = [["orders"], ["customers"]];
