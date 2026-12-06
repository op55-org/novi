import type {
  DatasourceSummary,
  FilterValues,
  Question,
  ResultSet,
  RunEvent,
  StructuredQuery,
  TableMetadata,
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
import { Gate, resultOf, stream } from "../dashboards/harness.tsx";
import { registry } from "../visualization/harness.tsx";
import { customers, DATASOURCE, datasource, orders } from "./fixtures.tsx";

/**
 * The app at a question, over a Novi API held in memory: the real router,
 * shell, and page. Runs stream as the server's do and can answer late;
 * saves are checked against the revision as the server checks them, and
 * someone else can save in between (`saveAsSomeoneElse`).
 */

const NOW = "2026-12-05T10:00:00.000Z";
export const COLLECTION_ID = "0193b000-0000-7000-8000-000000000002";

/** A saved question on the sample shop at revision 1. */
export function savedQuestion(id: string, name: string, query: StructuredQuery): Question {
  return {
    id,
    name,
    description: null,
    collectionId: COLLECTION_ID,
    dashboardId: null,
    datasourceId: DATASOURCE,
    query,
    visualization: { type: "auto", settings: {} },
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

/** A run the page asked for: of a saved question by id, or of a query it sent. */
export interface QuestionRunCall {
  questionId: string | null;
  query: StructuredQuery | null;
  fresh: boolean;
}

export class FakeQuestionApi {
  questions = new Map<string, Question>();
  tables: TableMetadata[] = [orders, customers];
  datasource: DatasourceSummary = datasource;
  /** The values each field lists, by field id. */
  fieldValues = new Map<string, FilterValues>();
  /** What a run answers: a result, or an error the server would send. */
  answer: (run: QuestionRunCall) => ResultSet | { code: string; message: string } = () =>
    resultOf([], []);
  /** Closed: runs answer once it is released. */
  runsGate = new Gate();
  /** What a run says at once, before its answer: a heartbeat waiting for a place, say. */
  heartbeats: RunEvent[] = [];
  runs: QuestionRunCall[] = [];
  updates: Record<string, unknown>[] = [];
  downloads: { path: string; body: Record<string, unknown> | undefined }[] = [];
  calls: Call[] = [];

  callsTo(method: string, path: RegExp): Call[] {
    return this.calls.filter((entry) => entry.method === method && path.test(entry.path));
  }

  /** Someone else saves a question: its next revision, with these changes. */
  saveAsSomeoneElse(id: string, changes: Partial<Question>): Question {
    const current = this.questions.get(id);
    if (!current) throw new Error(`No question ${id}.`);
    const next = { ...current, ...changes, revision: current.revision + 1 };
    this.questions.set(id, next);
    return next;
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

    const savedRun = /^POST \/api\/v1\/questions\/([^/]+)\/run$/.exec(route);
    const adHoc = route === "POST /api/v1/queries/run";
    if (savedRun || adHoc) {
      const run: QuestionRunCall = {
        questionId: savedRun?.[1] ?? null,
        query: adHoc ? ((body?.query ?? null) as StructuredQuery | null) : null,
        fresh: body?.fresh === true,
      };
      this.runs.push(run);
      const events = (): RunEvent[] => {
        const answered = this.answer(run);
        return "code" in answered
          ? [{ type: "error", error: answered }]
          : [{ type: "result", result: answered }];
      };
      return stream(events, this.runsGate, signal, [
        { type: "started", runId: `run-${this.runs.length}` },
        ...this.heartbeats,
      ]);
    }
    if (/^POST \/api\/v1\/(questions\/[^/]+|queries)\/download$/.test(route)) {
      this.downloads.push({ path: url.pathname, body });
      return new Response("id\n1\n", { headers: { "Content-Type": "text/csv" } });
    }
    const answer = this.route(route, url, body ?? {});
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  });

  private route(route: string, url: URL, body: Record<string, unknown>): Answer {
    if (route === "GET /api/v1/auth/status") {
      return ok({ setupRequired: false, signedIn: true, siteName: "Novi", methods: [] });
    }
    if (route === "GET /api/v1/me") return ok(me(false));
    if (route === "GET /api/v1/datasources") return ok({ datasources: [this.datasource] });
    if (route === `GET /api/v1/datasources/${DATASOURCE}/tables`) {
      return ok({ datasourceId: DATASOURCE, tables: this.tables });
    }
    if (route === "GET /api/v1/recents" || route === "GET /api/v1/search") return ok({ items: [] });
    const values = /^GET \/api\/v1\/fields\/([^/]+)\/values$/.exec(route);
    if (values?.[1]) {
      const list = this.fieldValues.get(values[1]);
      if (!list) return refuse(404, "not-found", "No values for that field.");
      const search = url.searchParams.get("search")?.toLowerCase() ?? "";
      return ok({
        ...list,
        values: list.values.filter((entry) => String(entry.value).toLowerCase().includes(search)),
      });
    }
    const get = /^GET \/api\/v1\/questions\/([^/]+)$/.exec(route);
    if (get?.[1]) {
      const found = this.questions.get(get[1]);
      return found ? ok(found) : refuse(404, "not-found", "There is no such question.");
    }
    const update = /^PATCH \/api\/v1\/questions\/([^/]+)$/.exec(route);
    if (update?.[1]) {
      this.updates.push(body);
      const found = this.questions.get(update[1]);
      if (!found) return refuse(404, "not-found", "There is no such question.");
      if (body.revision !== found.revision) {
        return refuse(409, "conflict", "Someone saved this question after you read it.");
      }
      const { revision: _revision, ...changes } = body;
      const next = { ...found, ...changes, revision: found.revision + 1 } as Question;
      this.questions.set(next.id, next);
      return ok(next);
    }
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }
}

/** Opens the app at `path` over `api`. */
export function openQuestion(
  api: FakeQuestionApi,
  path: string,
  /** `reload` keeps what the tab's session storage holds, as a reload of the page does. */
  options: { reload?: boolean } = {},
) {
  vi.stubGlobal("fetch", api.fetch);
  if (!options.reload) sessionStorage.clear();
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
