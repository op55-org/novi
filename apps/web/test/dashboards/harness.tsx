import {
  type Card,
  type CardInput,
  type CollectionNode,
  call,
  checkCopySize,
  checkDashboardDocument,
  col,
  type Dashboard,
  type DashboardDocument,
  type DashboardDraftRun,
  type DataAudience,
  type DatasourceSummary,
  DEFAULT_INSTANCE_SETTINGS,
  type Draft,
  dashboardDocumentSchema,
  dashboardRoutes,
  errorCodeSchema,
  type FieldOrigin,
  type FilterValues,
  invalidRequest,
  type Me,
  metadataFrom,
  NoviError,
  type OwnedQuestion,
  type Parameter,
  type ParameterValues,
  parameterAsks,
  parameterValuesSchema,
  type Query,
  type Question,
  querySchema,
  questionRoutes,
  type ResultColumn,
  type ResultSet,
  type RunEvent,
  runRoutes,
  type SqlStatement,
  type StructuredQuery,
  settingsForEveryone,
  type TableMetadata,
  targetKey,
  toRelationInfo,
} from "@novi/core";
import {
  type FilterTarget,
  filterTargets,
  parameterFilter,
  requiredMetadata,
  wireRefusal,
  withQuestions,
} from "@novi/query";
import type { FixtureRow, FixtureTarget, WindowsFixture } from "@novi/viz/fixtures";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";
import { onTestFinished, vi } from "vitest";
import type { z } from "zod";
import { createNoviApp, NoviApp } from "../../src/app/create.tsx";
import { documentOf, draftOf } from "../../src/features/dashboards/document.ts";
import { type Answer, type Call, me, ok, refuse } from "../admin/harness.tsx";
import { type FakeFiles, LIMITS } from "../files.ts";
import { BO, PASSWORD } from "../people.ts";
import { customers, DATASOURCE, datasource, orders } from "../questions/fixtures.tsx";
import { needsIn } from "../sql-variables.ts";
import { placeIn, savedListAnswer, tableFieldsAnswer, tableListAnswer } from "../tables.ts";
import { registry } from "../visualization/harness.tsx";
import { readOf, windowAsk, windowStream } from "../windows.ts";
import { partOf, readRequest } from "../wire.ts";
import { DASHBOARD_ID, dashboard, id } from "./fixtures.ts";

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
    encoding: baseType === "string" ? "string" : baseType === "boolean" ? "bool" : "f64",
    ...(field ? { field } : {}),
  };
}

/** A result of rows, column by column as the server sends it. */
export function resultOf(
  columns: ResultColumn[],
  rows: (string | number | boolean)[][],
): ResultSet {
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
    actions: { rename: true, edit: true, move: true, trash: true, restore: false, delete: false },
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
    ...needsIn(saved.query),
    ownedByDashboard: saved.dashboardId !== null,
    audience: saved.audience,
    // The dashboard's own question may be changed by whoever may edit the dashboard.
    canEdit: saved.dashboardId !== null || saved.actions.edit,
    revision: saved.revision,
  };
}

/** One of the dashboard's own questions as its document has it, from what is stored of it. */
const ownedOf = (stored: Question): OwnedQuestion => ({
  id: stored.id,
  name: stored.name,
  description: stored.description,
  query: stored.query,
  visualization: stored.visualization,
  revision: stored.revision,
});

/** One of the dashboard's own questions as the fake stores it: a question with no collection. */
export function ownedQuestion(owned: OwnedQuestion, revision = owned.revision ?? 1): Question {
  return {
    ...question(owned.id, owned.name, owned.query, owned.visualization.type),
    description: owned.description,
    visualization: owned.visualization,
    collectionId: null,
    dashboardId: DASHBOARD_ID,
    revision,
    actions: {
      rename: false,
      edit: false,
      move: false,
      trash: false,
      restore: false,
      delete: false,
    },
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

/** The server's words for a save over a newer one. */
const STALE =
  "Someone saved this dashboard since you opened it. Reload it to see their changes, then make yours again.";

/** What someone who may change a dashboard may do while it is in the trash. */
const IN_TRASH = {
  rename: false,
  edit: false,
  move: false,
  trash: false,
  restore: true,
  delete: false,
};

/** An error as its request is answered. */
const answerOf = (error: NoviError): Answer => ({ status: error.status, body: error.toBody() });

/** A body held to its route's contract, or its refusal: the server's words, at the server's paths. */
function heldTo<S extends z.ZodType>(
  contract: { body?: S | undefined },
  body: unknown,
): z.output<S> | NoviError {
  const parsed = contract.body?.safeParse(body);
  if (!parsed) throw new Error("This route takes no body.");
  return parsed.success ? parsed.data : invalidRequest(parsed.error, "body");
}

/** A thing's answer to someone who may not know whether it exists. */
const unseen = (what: string) =>
  new NoviError("not-found", `There is no such ${what}, or you do not have access to it.`);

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

/**
 * Whether the person may see what a card shows, as the server decides it:
 * its question is shown to them, or is in the trash, which it says only to
 * someone who may see it. One a newer Novi wrote says why too, and is seen
 * by no one, for whether they may see it cannot be told.
 */
function seesQuestion(card: Card): boolean {
  if (card.kind !== "question" || card.question.available) return true;
  return /\bin the trash\.$/.test(card.question.message ?? "");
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
  /** The copies made of it, by id. */
  copies = new Map<string, Dashboard>();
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
  /** The collections (by id) in the trash since the page read them: nothing is made in one. */
  trashed = new Set<string>();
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
  /** Whether what a filter lists cannot be read for now, as while the server is busy. */
  filterValuesFail = false;
  /** What was kept of them, which answers until they are asked for afresh. */
  keptFilterValues = new Map<string, FilterValues>();
  /** The values each filter offers, by parameter id. */
  filterValues = new Map<string, FilterValues>();
  /** Fields whose lists the person may read. */
  fieldValues = new Map<string, FilterValues>();
  /** Set to make the next save, or move, copy, trash or restore, find someone else's save first. */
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
  /** Closed: saves, and changes of the dashboard's place, answer once it is released. */
  savesGate = new Gate();
  /** Closed: what a move would do is answered once it is released, as it was when asked. */
  previewsGate = new Gate();
  /** Closed: the collections are listed once it is released. */
  treeGate = new Gate();
  /** Closed: reads of the dashboard answer once it is released. */
  readsGate = new Gate();
  /** Closed: reads of a question answer once it is released. */
  questionReadsGate = new Gate();
  readonly inputs = new Map<string, { gate: Gate; failure: Answer | null }>();
  /** The data source, as the person may use it. */
  datasource: DatasourceSummary = datasource;
  /** Closed: the list of data sources answers once it is released. */
  sourcesGate = new Gate();
  /** Answers the list of data sources with this instead, when set. */
  refuseSources: Answer | null = null;
  /** Whether there is any data a new question could be built on. */
  anyToAsk = true;
  /** The statement a built query compiles to, for "View the SQL". */
  statement: SqlStatement = { text: 'SELECT count(*) AS "count" FROM "orders"', params: [] };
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
   * The filters (by id) the person may not wire anew, for want of a right
   * the fake does not keep: a draft's run fails a card with a wire to one
   * that is not the saved card's own, naming the filter, and a save of it
   * is refused. A wire that does not fit needs no list: it is refused by
   * the query library's rule.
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
    const preview = /^POST \/api\/v1\/collections\/([^/]+)\/dashboard-run$/.exec(route);
    if (preview?.[1]) {
      const sent = heldTo(runRoutes.newDashboard, body);
      if (sent instanceof NoviError) return responseOf(sent);
      return this.streamCards(sent, signal, preview[1]);
    }
    const dashboardRun = /^POST \/api\/v1\/dashboards\/([^/]+)\/run$/.exec(route);
    if (dashboardRun) {
      const sent = heldTo(runRoutes.dashboard, body ?? {});
      if (sent instanceof NoviError) return responseOf(sent);
      return this.streamCards(sent, signal, undefined, dashboardRun[1]);
    }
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
      return this.files.answer(`${title}.${body?.format}`, this.person, signal);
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
      const refused = this.composedRefused(query);
      return stream(
        () =>
          refused
            ? [{ type: "error", error: refused.toBody().error }]
            : [{ type: "result", result: this.answerQuery(query) }, { type: "done" }],
        this.runsGate,
        signal,
      );
    }
    if (
      route === `PUT /api/v1/dashboards/${DASHBOARD_ID}` ||
      route === "POST /api/v1/dashboards" ||
      /^POST \/api\/v1\/dashboards\/[^/]+\/(move|copy|trash|restore)$/.test(route)
    )
      await this.savesGate.pass(signal);
    if (route === `GET /api/v1/dashboards/${DASHBOARD_ID}`) await this.readsGate.pass(signal);
    if (route === "GET /api/v1/collections") await this.treeGate.pass(signal);
    const questionIds = readIds({ method, path: url.pathname, body });
    if (questionIds.length > 0) {
      await this.questionReadsGate.pass(signal);
      for (const id of questionIds) await this.inputs.get(id)?.gate.pass(signal);
    }
    if (route === `POST /api/v1/datasources/${DATASOURCE}/tables/fields`) {
      await this.fieldReadsGate.pass(signal);
    }
    if (route === "GET /api/v1/datasources") await this.sourcesGate.pass(signal);
    const answer = this.route(method, url, route, body ?? {});
    if (route.endsWith("/move-preview")) await this.previewsGate.pass(signal);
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
    // A value its filter cannot take is refused, as the server refuses it, and never left out.
    for (const wire of card?.wiring ?? []) {
      const filter = filters.find((each) => each.id === wire.parameterId);
      const made = filter && parameterFilter(filter, col("value"), parameters[filter.id]);
      if (made && "error" in made) {
        const message = `${filter.name}: ${made.error}`;
        const details = { parameterId: filter.id };
        const error = { code: "invalid-query", message, details };
        return { type: "error", ...(key ? { key } : {}), error };
      }
    }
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

  private streamCards(
    body: Record<string, unknown>,
    signal: AbortSignal | null,
    creatingIn?: string,
    dashboardId = "",
  ): Response {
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
    if (draft) return this.streamDraft(cardIds, parameters, draft, signal, creatingIn);
    // The cards are answered as the board is when the answer is written.
    const events = (): RunEvent[] => {
      const list: RunEvent[] = [];
      const { cards } = this.copies.get(dashboardId) ?? this.board;
      for (const id of cardIds) {
        const card = cards.find((each) => each.id === id);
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
   * the draft does not have, or a document that fails its own checks.
   * A wire the person cannot make fails just its card.
   * A card runs its question, or the draft's query
   * of it (recorded in `queryRuns`).
   */
  private streamDraft(
    cardIds: string[],
    values: ParameterValues,
    draft: DashboardDraftRun,
    signal: AbortSignal | null,
    creatingIn?: string,
  ): Response {
    const whole = (error: NoviError): RunEvent[] => [
      { type: "error", error: error.toBody().error },
      { type: "done" },
    ];
    const filters = new Map(draft.parameters.map((each) => [each.id, each]));
    const events = (): RunEvent[] => {
      const refused = creatingIn ? this.placeRefused(creatingIn) : this.changeRefused();
      if (refused) return whole(refused);
      try {
        checkDashboardDocument(draft);
      } catch (error) {
        if (error instanceof NoviError) return whole(error);
        throw error;
      }
      const kept = creatingIn ? null : this.storedFilterRefused(draft.parameters);
      if (kept) return whole(kept);
      const unknown = Object.keys(values).find((id) => !filters.has(id));
      if (unknown !== undefined) {
        return whole(
          new NoviError("invalid-request", `This dashboard has no filter "${unknown}".`),
        );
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
        const saved = creatingIn ? undefined : this.board.cards.find((each) => each.id === id);
        const wire = this.wireRefused(card, draft.parameters, creatingIn);
        if (wire) {
          list.push({ type: "error", key: id, error: wire.toBody().error });
          continue;
        }
        if (card.query) {
          this.queryRuns.push(card.query);
          const refused = this.composedRefused(card.query);
          list.push(
            refused
              ? { type: "error", key: id, error: refused.toBody().error }
              : { type: "result", key: id, result: this.answerQuery(card.query) },
          );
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
      : (this.placeRefused(to)?.message ?? null);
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

  /** One question, read alone or with others. */
  private readQuestion(id: string): Answer {
    const failure = this.inputs.get(id)?.failure;
    if (failure) return failure;
    if (this.refuseQuestionReads) return this.refuseQuestionReads;
    const found = this.questions.get(id);
    return found
      ? ok(found)
      : refuse(404, "not-found", "There is no such question, or you do not have access to it.");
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
    if (route === "GET /api/v1/question-data") return ok({ any: this.anyToAsk });
    if (route === "GET /api/v1/datasources") {
      return this.refuseSources ?? ok({ datasources: [this.datasource] });
    }
    if (route === "POST /api/v1/queries/sql") {
      return this.writesSql()
        ? ok(this.statement)
        : refuse(
            403,
            "forbidden",
            "Seeing a question's SQL needs permission to write SQL on its data source. Ask an administrator for it.",
          );
    }
    if (route === `GET /api/v1/datasources/${DATASOURCE}/questions`) {
      const call = { method, path: url.pathname, query: url.searchParams, body };
      return savedListAnswer(this.datasource, this.tables, this.questions, call, this.collections);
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
      return ok(
        settingsForEveryone({
          ...DEFAULT_INSTANCE_SETTINGS,
          revision: 0,
          limits: { ...LIMITS, downloadRows: this.files?.limit ?? LIMITS.downloadRows },
        }),
      );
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
          place: placeIn(this.collections, each.collectionId),
          display: each.visualization.type,
          archived: false,
          updatedAt: NOW,
          revision: each.revision,
          actions: each.actions,
        }));
      if (recent) return ok({ items: items.map((item) => ({ ...item, openedAt: NOW })) });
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
    if (questionGet?.[1]) return this.readQuestion(questionGet[1]);
    if (route === "POST /api/v1/questions/read") {
      const parsed = questionRoutes.read.body?.safeParse(body);
      if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
      const answers = parsed.data.ids.map((id) => ({ id, answer: this.readQuestion(id) }));
      // A refusal is its question's alone; a server that fails, fails the request.
      const failed = answers.find(({ answer }) => answer.status >= 500);
      if (failed) return failed.answer;
      return ok({
        questions: answers.map(({ id, answer }) =>
          answer.status === 200
            ? { question: answer.body }
            : { id, ...(answer.body as Record<string, unknown>) },
        ),
      });
    }
    const field = /^GET \/api\/v1\/fields\/([^/]+)\/values$/.exec(route);
    if (field?.[1]) {
      const list = this.fieldValues.get(field[1]);
      return list ? ok(list) : refuse(403, "forbidden", "You may not list this field's values.");
    }
    const values = /^POST \/api\/v1\/dashboards\/([^/]+)\/parameters\/([^/]+)\/values$/.exec(route);
    if (values?.[2]) {
      if (this.refuseDashboard) return this.refuseDashboard;
      const sent = heldTo(runRoutes.parameterValues, body);
      if (sent instanceof NoviError) return answerOf(sent);
      if (this.filterValuesFail) return refuse(503, "unavailable", "Try again.");
      const list =
        values[1] === this.board.id && this.board.parameters.some((p) => p.id === values[2])
          ? ((body.fresh ? undefined : this.keptFilterValues.get(values[2])) ??
            this.filterValues.get(values[2]))
          : undefined;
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
      if (body.revision !== this.board.revision) return refuse(409, "conflict", STALE);
      const parsed = dashboardDocumentSchema.safeParse(
        documentOf(draftOf(draft), this.board.revision),
      );
      if (!parsed.success) return answerOf(invalidRequest(parsed.error, "body"));
      return this.save(parsed.data);
    }
    if (route === `GET /api/v1/dashboards/${DASHBOARD_ID}`) {
      return this.refuseDashboard ?? this.answered();
    }
    const copy = /^GET \/api\/v1\/dashboards\/([^/]+)$/.exec(route);
    if (copy?.[1] && this.copies.has(copy[1])) return ok(this.copies.get(copy[1]));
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
          delete: false,
        },
        audience: node.audience,
      });
    }
    const listed = /^GET \/api\/v1\/collections\/([^/]+)\/items$/.exec(route);
    if (listed?.[1]) {
      const items = [this.board, ...this.copies.values()]
        .filter((each) => each.collectionId === listed[1] && !each.archived)
        .map((each) => ({
          type: "dashboard",
          id: each.id,
          name: each.name,
          description: each.description,
          collectionId: each.collectionId,
          dashboardId: null,
          place: placeIn(this.collections, each.collectionId),
          display: null,
          archived: false,
          updatedAt: each.updatedAt,
          revision: each.revision,
          actions: each.actions,
        }));
      return ok({ items, nextCursor: null });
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
    if (route === `POST /api/v1/dashboards/${DASHBOARD_ID}/copy`) return this.copy(body);
    if (route === `POST /api/v1/dashboards/${DASHBOARD_ID}/trash`) {
      return this.changePlace(body, "trash", { archived: true, actions: IN_TRASH });
    }
    if (route === `POST /api/v1/dashboards/${DASHBOARD_ID}/restore`) {
      return this.changePlace(body, "restore", { archived: false, actions: dashboard().actions });
    }
    if (route === `POST /api/v1/dashboards/${DASHBOARD_ID}/move`) {
      const refused = this.placeChangeRefused(body.revision, "move");
      if (refused) return answerOf(refused);
      const collectionId = String(body.collectionId);
      const unfit = this.placeRefused(collectionId);
      if (unfit) return answerOf(unfit);
      const to = this.collections.find((node) => node.id === collectionId) ?? {
        id: collectionId,
        audience: { kind: "personal" as const },
      };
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
      return this.answered();
    }
    const draft = /^GET \/api\/v1\/drafts\/([^/]+)$/.exec(route);
    if (draft?.[1]) {
      const found = this.drafts.get(draft[1]);
      return found
        ? ok(found)
        : refuse(404, "not-found", "There is no such draft, or it has expired.");
    }
    if (route === "POST /api/v1/dashboards") {
      const sent = heldTo(dashboardRoutes.create, body);
      if (sent instanceof NoviError) return answerOf(sent);
      if ("cards" in sent) {
        const { draftId, collectionId, ...document } = sent;
        return this.saveFromPage({ ...document, revision: 1 }, draftId, collectionId);
      }
      const refused = this.placeRefused(sent.collectionId);
      if (refused) return answerOf(refused);
      this.board = dashboard({ ...sent, description: sent.description ?? null });
      return this.answered();
    }
    if (route === `PUT /api/v1/dashboards/${DASHBOARD_ID}`) {
      const sent = heldTo(dashboardRoutes.save, body);
      if (sent instanceof NoviError) return answerOf(sent);
      const { draftId, ...document } = sent;
      return this.saveFromPage(document, draftId);
    }
    void method;
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }

  /**
   * The stored filter a save or a draft's run of `parameters` would change
   * in what it asks, or take off, where the person may not see every card
   * (`seesQuestion`), refused naming it; null when there is none.
   */
  private storedFilterRefused(parameters: readonly Parameter[]): NoviError | null {
    if (this.board.cards.every(seesQuestion)) return null;
    const given = new Map(parameters.map((each) => [each.id, each]));
    for (const stored of this.board.parameters) {
      const kept = given.get(stored.id);
      if (kept === undefined || parameterAsks(kept) !== parameterAsks(stored)) {
        return new NoviError("forbidden", STORED_FILTER_REFUSED, {
          details: { parameterId: stored.id },
        });
      }
    }
    return null;
  }

  /** Whether the person may write SQL on the data source. */
  private writesSql(): boolean {
    const { sourceLevel, canWriteNative } = this.datasource.access;
    return sourceLevel === "query" && canWriteNative;
  }

  /** Why the person may not run, or save, a query they composed: SQL they may not write. */
  private composedRefused(query: Query): NoviError | null {
    if (query.type !== "native" || this.writesSql()) return null;
    return new NoviError(
      "forbidden",
      this.datasource.access.sourceLevel === "query"
        ? "You may build questions on this data source, but not write SQL on it or build on questions written in SQL."
        : "SQL needs access to the whole data source, and permission to write SQL on it. Ask an administrator for access.",
    );
  }

  /** Why the person may not change the dashboard; null when they may. */
  private changeRefused(): NoviError | null {
    return this.board.actions.edit
      ? null
      : new NoviError(
          "forbidden",
          "You can see this dashboard but not change it. Ask an administrator for edit access.",
        );
  }

  /**
   * Why the person may not move the dashboard, put it in the trash, or take
   * it out, in the order the server decides: whether they may change it,
   * the revision, then whether it is in the trash. Someone else's save on
   * its way (`theirs`) is there first.
   */
  private placeChangeRefused(
    revision: unknown,
    action: "move" | "trash" | "restore",
  ): NoviError | null {
    this.meanwhile();
    const { actions, archived } = this.board;
    if (!actions.edit && !actions.restore) return this.changeRefused();
    if (revision !== this.board.revision) return new NoviError("conflict", STALE);
    if (action === "restore")
      return archived ? null : new NoviError("conflict", "This dashboard is not in the trash.");
    return archived
      ? new NoviError("conflict", "This dashboard is in the trash. Restore it before changing it.")
      : null;
  }

  /** Puts the dashboard in the trash or takes it out, at a new revision. */
  private changePlace(
    body: Record<string, unknown>,
    action: "trash" | "restore",
    change: Pick<Dashboard, "archived" | "actions">,
  ): Answer {
    const sent = heldTo(dashboardRoutes[action], body);
    if (sent instanceof NoviError) return answerOf(sent);
    const refused = this.placeChangeRefused(sent.revision, action);
    if (refused) return answerOf(refused);
    this.board = { ...this.board, ...change, revision: this.board.revision + 1 };
    return this.answered();
  }

  /** The dashboard as it answers the person, who is told how much a copy leaves out. */
  private answered(): Answer {
    const { board } = this;
    return ok({ ...board, copyLeavesOut: board.archived ? 0 : this.notInCopy(board).length });
  }

  /**
   * The cards a copy leaves out, as the server decides it: those of a
   * question the person may not see (`seesQuestion`), and those of the dashboard's own questions that are built on a question of a
   * dashboard that is not in the copy.
   */
  private notInCopy(board: Dashboard): Card[] {
    const held = new Map(board.questions.map((each) => [each.id, each.query]));
    const missing = (each: string) =>
      !held.has(each) && (this.questions.get(each)?.dashboardId ?? null) !== null;
    let before: number;
    do {
      before = held.size;
      for (const [each, query] of held) {
        if (requiredMetadata(query).questions.some(missing)) held.delete(each);
      }
    } while (held.size < before);
    const own = new Set(board.questions.map((each) => each.id));
    return board.cards.filter((card) => {
      if (card.kind !== "question") return false;
      if (own.has(card.questionId)) return !held.has(card.questionId);
      return !seesQuestion(card);
    });
  }

  /** Someone else's save, there before what the person sends. */
  private meanwhile(): void {
    if (this.theirs) this.board = this.theirs;
    this.theirs = null;
  }

  /**
   * A copy of the dashboard as saved, as the server makes it: refused in
   * its order, to someone who may not see the dashboard before anything
   * else, and made of new rows. Its own questions come along under ids of
   * their own, each card shows the row made for it, and a card of any other
   * question still shows that one. What the server would leave out
   * (`notInCopy`) is left out, and counted.
   */
  private copy(body: Record<string, unknown>): Answer {
    const sent = heldTo(dashboardRoutes.copy, body);
    if (sent instanceof NoviError) return answerOf(sent);
    if (this.refuseDashboard) return this.refuseDashboard;
    this.meanwhile();
    const { board } = this;
    if (sent.revision !== board.revision) return refuse(409, "conflict", STALE);
    if (board.archived)
      return refuse(
        409,
        "conflict",
        "This dashboard is in the trash. Restore it before copying it.",
      );
    const { collectionId } = sent;
    const refused = this.placeRefused(collectionId);
    if (refused) return refuse(refused.status, refused.code, refused.message, { collectionId });
    const copyId = id();
    const out = new Set(this.notInCopy(board));
    const cards = board.cards.filter((card) => !out.has(card));
    const shown = new Set(cards.map((card) => card.kind === "question" && card.questionId));
    const own = board.questions.filter((each) => shown.has(each.id));
    const tabIds = new Map(board.tabs.map((tab) => [tab.id, id()]));
    const questionIds = new Map(own.map((each) => [each.id, id()]));
    const place = this.collections.find((each) => each.id === collectionId);
    const audience: Dashboard["audience"] = place?.audience ?? { kind: "personal" };
    const rows = new Map(
      own.map((each) => {
        const made = {
          ...each,
          id: questionIds.get(each.id) ?? each.id,
          query: withQuestions(each.query, questionIds),
          revision: 1,
        };
        return [each.id, { ...ownedQuestion(made, 1), dashboardId: copyId, audience }] as const;
      }),
    );
    const document = {
      name: sent.name,
      description: sent.description === undefined ? board.description : sent.description,
      parameters: board.parameters,
      tabs: board.tabs.map((tab) => ({ ...tab, id: tabIds.get(tab.id) ?? tab.id })),
      cards: cards.map((card): Card => {
        const placed = {
          id: id(),
          tabId: card.tabId === null ? null : (tabIds.get(card.tabId) ?? card.tabId),
        };
        if (card.kind !== "question") return { ...card, ...placed };
        const row = rows.get(card.questionId);
        return row
          ? { ...card, ...placed, questionId: row.id, question: shownOf(row) }
          : { ...card, ...placed };
      }),
    };
    try {
      const { questions: _none, ...layout } = documentOf({ ...document, questions: [] }, 1);
      checkCopySize(layout);
    } catch (error) {
      if (error instanceof NoviError) return answerOf(error);
      throw error;
    }
    for (const row of rows.values()) this.questions.set(row.id, row);
    const copied = dashboard({
      ...document,
      id: copyId,
      collectionId,
      audience,
      questions: [...rows.values()].map(ownedOf),
    });
    this.copies.set(copyId, copied);
    return ok({ dashboard: copied, leftOut: out.size });
  }

  /** Why the person may not make something in a collection; null when they may. */
  private placeRefused(id: string): NoviError | null {
    const own = this.person?.user.personalCollectionId === id;
    const node = this.collections.find((each) => each.id === id);
    if (!own && !node) return unseen("collection");
    if (!own && !node?.canEdit) {
      return new NoviError(
        "forbidden",
        "You can see this collection but not change it. Ask an administrator for edit access.",
      );
    }
    return this.trashed.has(id)
      ? new NoviError(
          "conflict",
          "That collection is in the trash. Restore it, or choose another collection.",
        )
      : null;
  }

  /**
   * Why a card's wires are refused; null when they are not. A wire is the
   * saved card's own, and stays, when that card shows the same question as
   * saved, has the wire, and its filter asks what it asked then. Any other
   * must fit the query the card runs, by the server's own rule
   * (`wireRefusal`), and one to a filter in `unwirable` is refused.
   */
  private wireRefused(
    card: Pick<DashboardDraftRun["cards"][number], "id" | "questionId" | "query" | "wiring">,
    filters: readonly Parameter[],
    creatingIn: string | undefined,
  ): NoviError | null {
    const saved = creatingIn ? undefined : this.board.cards.find((each) => each.id === card.id);
    const stored =
      saved?.kind === "question" && saved.questionId === card.questionId && !card.query
        ? saved.wiring
        : [];
    const asks = (each: Parameter | undefined) => each && parameterAsks(each);
    // A card of the test's own board may show a question the fake has no query of.
    const query = card.query ?? this.questions.get(card.questionId)?.query;
    for (const wire of card.wiring) {
      const filter = filters.find((each) => each.id === wire.parameterId);
      if (!filter) continue;
      const before = this.board.parameters.find((each) => each.id === wire.parameterId);
      const own =
        stored.some(
          (each) =>
            each.parameterId === wire.parameterId &&
            targetKey(each.target) === targetKey(wire.target),
        ) && asks(filter) === asks(before);
      if (own) continue;
      const details = { parameterId: filter.id };
      const unfit = query && wireRefusal(filter, query, wire.target, this.offeredBy(query));
      if (unfit) return new NoviError("invalid-request", unfit, { details });
      if (!this.unwirable.has(filter.id)) continue;
      return new NoviError(
        "forbidden",
        `You may not filter this card by “${filter.name}”: that needs permission to query what its question reads. Ask an administrator for it.`,
        { details },
      );
    }
    return null;
  }

  /** What a query offers a filter, from the tables and the questions the fake has. */
  private offeredBy(query: Query): FilterTarget[] {
    if (query.type !== "structured") return [];
    const saved = [...this.questions.values()].map(({ id, name, resultColumns }) => [
      id,
      { name, columns: resultColumns },
    ]);
    return filterTargets(
      query,
      metadataFrom(this.tables.map(toRelationInfo), Object.fromEntries(saved)),
    );
  }

  private saveFromPage(
    document: DashboardDocument,
    draftId: string | undefined,
    creatingIn?: string,
  ): Answer {
    const finished = draftId && this.finishedDrafts.get(draftId);
    this.savedDrafts.push(draftId ?? null);
    if (finished && (creatingIn || finished.id !== DASHBOARD_ID)) {
      this.saves.push(document);
      return refuse(409, "conflict", DRAFT_SAVED_ALREADY, {
        draftSaved: true,
        ...(finished.seen ? { savedAs: { kind: "dashboard", id: finished.id } } : {}),
      });
    }
    if (creatingIn) {
      const refused = this.placeRefused(creatingIn);
      if (refused) {
        this.saves.push(document);
        // It says that the place is what was refused, so the page asks for another.
        const details = { collectionId: creatingIn };
        return answerOf(new NoviError(refused.code, refused.message, { details }));
      }
    } else {
      const refused = this.changeRefused();
      if (refused) return answerOf(refused);
    }
    const answer = this.save(document, creatingIn);
    if (answer.status === 200 && draftId && this.drafts.get(draftId)?.kind === "dashboard") {
      this.drafts.delete(draftId);
      this.finishedDrafts.set(draftId, { id: DASHBOARD_ID, seen: true });
    }
    return answer;
  }

  private save(document: DashboardDocument, creatingIn?: string): Answer {
    this.saves.push(document);
    if (!creatingIn && this.theirs) {
      this.board = this.theirs;
      this.theirs = null;
    }
    if (!creatingIn && document.revision !== this.board.revision) {
      return refuse(409, "conflict", STALE);
    }
    try {
      checkDashboardDocument(document);
    } catch (error) {
      if (error instanceof NoviError) return answerOf(error);
      throw error;
    }
    // The dashboard's own questions, as the server makes and changes them with the save.
    const shownIds = new Set(
      document.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
    );
    const owned = new Map<string, Question>();
    for (const input of document.questions ?? []) {
      const stored = this.questions.get(input.id);
      if (stored && (creatingIn || stored.dashboardId !== DASHBOARD_ID)) {
        return refuse(
          409,
          "conflict",
          `The dashboard's question “${input.name}” has an id another question has. Give it a new id, then save again.`,
        );
      }
      // A query it makes or changes is one the person composed; one as it is stored is not.
      // The server reads what it stores by its schema, as it reads what is sent.
      const sameQuery =
        stored !== undefined &&
        JSON.stringify(querySchema.parse(stored.query)) === JSON.stringify(input.query);
      const composed = sameQuery
        ? null
        : (this.composedRefused(input.query) ?? this.builtElsewhere(input.query, creatingIn));
      if (!stored) {
        // One that was read and is not there is not found: it cannot be made again under its id.
        if (input.revision !== undefined) return answerOf(unseen("question"));
        if (composed) return answerOf(composed);
        owned.set(input.id, ownedQuestion(input, 1));
        continue;
      }
      const same =
        !stored.archived &&
        stored.name === input.name &&
        stored.description === input.description &&
        sameQuery &&
        JSON.stringify(stored.visualization) === JSON.stringify(input.visualization);
      if (same) continue;
      if (composed) return answerOf(composed);
      // Nothing changes a question in the trash, so one coming back takes what is sent.
      if (!stored.archived && input.revision !== stored.revision) {
        return refuse(
          409,
          "conflict",
          `Someone changed the question “${input.name}” since you opened the dashboard. Reload it to see their changes, then make yours again.`,
        );
      }
      owned.set(input.id, ownedQuestion(input, stored.revision + 1));
    }
    const kept = creatingIn ? null : this.storedFilterRefused(document.parameters);
    if (kept) return answerOf(kept);
    const cards: Card[] = [];
    for (const card of document.cards) {
      const placed = this.placedCard(card, owned, document, creatingIn);
      if (placed instanceof NoviError) return answerOf(placed);
      cards.push(placed);
    }
    for (const [id, changed] of owned) this.questions.set(id, changed);
    // Its own questions no card shows any longer go to the trash.
    for (const card of creatingIn ? [] : this.board.cards) {
      if (card.kind !== "question" || shownIds.has(card.questionId)) continue;
      const stored = this.questions.get(card.questionId);
      if (stored?.dashboardId === DASHBOARD_ID) {
        this.questions.set(stored.id, { ...stored, archived: true, revision: stored.revision + 1 });
      }
    }
    this.board = {
      ...(creatingIn ? dashboard({ collectionId: creatingIn }) : this.board),
      name: document.name,
      description: document.description,
      parameters: document.parameters,
      tabs: document.tabs,
      cards,
      questions: [...shownIds].flatMap((id) => {
        const stored = this.questions.get(id);
        if (stored?.dashboardId !== DASHBOARD_ID || stored.archived) return [];
        return [ownedOf(stored)];
      }),
      revision: creatingIn ? 1 : this.board.revision + 1,
    };
    return this.answered();
  }

  /** Why a question the dashboard's save brings may not be built on another dashboard's. */
  private builtElsewhere(query: Query, creatingIn: string | undefined): NoviError | null {
    for (const each of requiredMetadata(query).questions) {
      const source = this.questions.get(each);
      const from = source?.dashboardId ?? null;
      if (!source || from === null || (!creatingIn && from === DASHBOARD_ID)) continue;
      return new NoviError(
        "invalid-request",
        `“${source.name}” belongs to a dashboard, and only that dashboard's own questions can be built on it. Build on a question saved in a collection instead.`,
        { details: { questionId: source.id } },
      );
    }
    return null;
  }

  /**
   * A card as the server stores one a save sends, or why it is refused. A
   * card whose question is not shown to the person is kept whole but for
   * its place; any other shows a question that is there, in their sight and
   * out of the trash, the dashboard's own or in a collection, wired as they
   * may wire it.
   */
  private placedCard(
    card: CardInput,
    owned: ReadonlyMap<string, Question>,
    { parameters }: DashboardDocument,
    creatingIn: string | undefined,
  ): Card | NoviError {
    if (card.kind !== "question") return card;
    const shows = creatingIn
      ? []
      : this.board.cards.flatMap((each) => (each.kind === "question" ? [each] : []));
    const stored = shows.find((each) => each.id === card.id);
    if (stored && !stored.question.available) {
      return {
        ...card,
        questionId: stored.questionId,
        question: stored.question,
        overrides: stored.overrides,
        wiring: stored.wiring,
      };
    }
    const made = owned.get(card.questionId);
    const known = made ?? this.questions.get(card.questionId);
    // A card of the test's own board stands for a question the server has.
    const shown = known
      ? shownOf(known)
      : shows.find((each) => each.questionId === card.questionId)?.question;
    const why = known?.archived
      ? "This question is in the trash."
      : shown?.available === false
        ? shown.message
        : undefined;
    if (why !== undefined) {
      return new NoviError("invalid-request", `${why} Take its card off the dashboard to save it.`);
    }
    if (!shown?.available) {
      return new NoviError(
        "forbidden",
        "A card shows a question you do not have access to, or one in the trash.",
      );
    }
    if (known?.dashboardId && (creatingIn ? !made : known.dashboardId !== DASHBOARD_ID)) {
      return new NoviError(
        "invalid-request",
        "A card shows a question that belongs to another dashboard.",
      );
    }
    const wiring = card.wiring ?? [];
    const refused = this.wireRefused(
      { ...card, wiring, ...(made ? { query: made.query } : {}) },
      parameters,
      creatingIn,
    );
    return refused ?? { ...card, question: shown, overrides: card.overrides ?? {}, wiring };
  }
}

/** An error as a response of its own, before anything is streamed. */
function responseOf(error: NoviError): Response {
  return Response.json(error.toBody(), { status: error.status });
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
  return { ...view, router, queryClient, keep: app.keep(), toaster: app.toaster };
}

/** Adds a filter on a column of the dashboard's questions; gives the settings that open, by the filter's name. */
export async function addFilter(
  user: ReturnType<typeof userEvent.setup>,
  column: string,
  name = column,
): Promise<HTMLElement> {
  await user.click(await screen.findByRole("button", { name: "Add a filter" }));
  await user.click(await screen.findByRole("option", { name: new RegExp(`^${column}`) }));
  return screen.findByRole("dialog", { name });
}

/** Opens what a filter's settings say card by card, where it is folded; gives a card's choice. */
export async function filterQuestions(
  user: ReturnType<typeof userEvent.setup>,
  settings: HTMLElement,
): Promise<(card: string) => HTMLElement> {
  const toggle = within(settings).getByRole("button", { name: /^Questions/ });
  if (toggle.getAttribute("aria-expanded") === "false") await user.click(toggle);
  return (card) => within(settings).getByRole("combobox", { name: card });
}

/** The questions a request reads, alone or together; none for a request that reads none. */
function readIds(call: Pick<Call, "method" | "path" | "body">): string[] {
  const alone = /^\/api\/v1\/questions\/([^/?]+)$/.exec(call.path)?.[1];
  if (call.method === "GET" && alone) return [alone];
  if (call.method !== "POST" || alone !== "read") return [];
  return Array.isArray(call.body?.ids) ? call.body.ids.map(String) : [];
}

/** The questions each request for some asked for, in the order sent. */
export function questionReads(api: FakeDashboardApi): string[][] {
  return api.calls.map(readIds).filter((ids) => ids.length > 0);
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
