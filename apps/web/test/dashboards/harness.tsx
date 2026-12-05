import {
  type Card,
  type CardInput,
  call,
  col,
  type Dashboard,
  type DashboardDocument,
  type FieldOrigin,
  type FilterValues,
  type ParameterValues,
  type Question,
  type ResultColumn,
  type ResultSet,
  type RunEvent,
  type StructuredQuery,
} from "@novi/core";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { createQueryClient } from "../../src/api/queries.ts";
import { createAppRouter } from "../../src/app/router.tsx";
import { VisualizationRegistryProvider } from "../../src/features/visualization/index.ts";
import { ToastProvider, TooltipProvider } from "../../src/ui/index.ts";
import { type Answer, type Call, me, ok, refuse } from "../admin/harness.tsx";
import { customers, DATASOURCE, datasource, orders } from "../questions/fixtures.tsx";
import { registry } from "../visualization/harness.tsx";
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
export function resultOf(
  columns: ResultColumn[],
  rows: (string | number)[][],
  cachedAt: string | null = null,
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
    cachedAt,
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
    canEdit: true,
    canEditQuery: true,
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
    ownedByDashboard: false,
    canEdit: saved.canEdit,
  };
}

/** A run the page asked for. */
export interface RunCall {
  cardIds: string[];
  parameters: ParameterValues;
  fresh: boolean;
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

/**
 * Novi's API in memory for a dashboard page. `answer` says what each
 * question answers, given the parameters sent and the card as saved (for a
 * card run as the dashboard's): a result, or an error. Runs and saves can
 * be made to answer late (`runsGate`, `savesGate`), as a slow server does.
 */
export class FakeDashboardApi {
  board: Dashboard = dashboard();
  questions = new Map<string, Question>(
    Object.values(QUESTIONS).map((entry) => [entry.question.id, entry.question]),
  );
  /** The questions the person opened recently; none, as on a new installation. */
  opened = new Set<string>();
  answer: (
    questionId: string,
    parameters: ParameterValues,
    card?: Extract<Card, { kind: "question" }>,
  ) => ResultSet | { code: string; message: string } = (questionId) => {
    const found = Object.values(QUESTIONS).find((entry) => entry.question.id === questionId);
    return found ? found.answer(1) : { code: "not-found", message: "There is no such question." };
  };
  /** The values each filter offers, by parameter id. */
  filterValues = new Map<string, FilterValues>();
  /** Set to make the next save find someone else's save first. */
  theirs: Dashboard | null = null;
  /** Answers the dashboard itself with this instead, when set. */
  refuseDashboard: Answer | null = null;
  /**
   * Makes the dashboard's run fail as a whole, as a server does: the request
   * never reaches it, or the stream ends before it answers every card.
   */
  runsFail: "unreachable" | "ends early" | null = null;
  /** Closed: runs answer once it is released. */
  runsGate = new Gate();
  /** Closed: saves answer once it is released. */
  savesGate = new Gate();
  runs: RunCall[] = [];
  questionRuns: string[] = [];
  saves: DashboardDocument[] = [];
  calls: Call[] = [];

  callsTo(method: string, path: RegExp): Call[] {
    return this.calls.filter((entry) => entry.method === method && path.test(entry.path));
  }

  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://novi.test");
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    this.calls.push({ method, path: url.pathname + url.search, body });
    const route = `${method} ${url.pathname}`;

    const signal = init?.signal ?? null;
    const dashboardRun = /^POST \/api\/v1\/dashboards\/([^/]+)\/run$/.exec(route);
    if (dashboardRun) return this.streamCards(body ?? {}, signal);
    const questionRun = /^POST \/api\/v1\/questions\/([^/]+)\/run$/.exec(route);
    if (questionRun?.[1]) {
      const id = questionRun[1];
      this.questionRuns.push(id);
      return stream(() => [this.event(id, undefined, {}), { type: "done" }], this.runsGate, signal);
    }
    if (route === `PUT /api/v1/dashboards/${DASHBOARD_ID}`) await this.savesGate.pass(signal);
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
  ): RunEvent {
    const answered = this.answer(questionId, parameters, card);
    if ("code" in answered) return { type: "error", ...(key ? { key } : {}), error: answered };
    return { type: "result", ...(key ? { key } : {}), result: answered };
  }

  private streamCards(body: Record<string, unknown>, signal: AbortSignal | null): Response {
    const cardIds = Array.isArray(body.cardIds) ? body.cardIds.map(String) : [];
    const parameters = (body.parameters ?? {}) as ParameterValues;
    this.runs.push({ cardIds, parameters, fresh: body.fresh === true });
    if (this.runsFail === "unreachable") throw new TypeError("Failed to fetch");
    if (this.runsFail === "ends early") return stream(() => [], this.runsGate, signal);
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

  private route(method: string, url: URL, route: string, body: Record<string, unknown>): Answer {
    if (route === "GET /api/v1/auth/status") {
      return ok({ setupRequired: false, signedIn: true, siteName: "Novi", methods: [] });
    }
    if (route === "GET /api/v1/me") return ok(me(true));
    if (route === "GET /api/v1/datasources") return ok({ datasources: [datasource] });
    if (route === `GET /api/v1/datasources/${DATASOURCE}/tables`) {
      return ok({ datasourceId: DATASOURCE, tables: [orders, customers] });
    }
    if (route === "GET /api/v1/recents" || route === "GET /api/v1/search") {
      const search = url.searchParams.get("q")?.toLowerCase() ?? "";
      const recent = route === "GET /api/v1/recents";
      const items = [...this.questions.values()]
        .filter((each) =>
          recent ? this.opened.has(each.id) : each.name.toLowerCase().includes(search),
        )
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
          canEdit: true,
        }));
      return ok({ items });
    }
    const questionGet = /^GET \/api\/v1\/questions\/([^/]+)$/.exec(route);
    if (questionGet?.[1]) {
      const found = this.questions.get(questionGet[1]);
      return found ? ok(found) : refuse(404, "not-found", "There is no such question.");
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
    if (route === `GET /api/v1/dashboards/${DASHBOARD_ID}`) {
      return this.refuseDashboard ?? ok(this.board);
    }
    if (route === `PUT /api/v1/dashboards/${DASHBOARD_ID}`)
      return this.save(body as unknown as DashboardDocument);
    void method;
    return refuse(404, "not-found", `The fake has no ${route}.`);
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

/** Opens the app at `path` over `api`; every card counts as in view. */
export function openDashboard(api: FakeDashboardApi, path = `/dashboard/${DASHBOARD_ID}`) {
  vi.stubGlobal("fetch", api.fetch);
  vi.stubGlobal("IntersectionObserver", undefined);
  // An edit kept while a question was built for the dashboard belongs to that test alone.
  sessionStorage.clear();
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    queries: { ...queryClient.getDefaultOptions().queries, retry: false },
  });
  const router = createAppRouter(queryClient, {
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <VisualizationRegistryProvider registry={registry}>
        <TooltipProvider>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </TooltipProvider>
      </VisualizationRegistryProvider>
    </QueryClientProvider>,
  );
  return { ...view, router, queryClient };
}
