import {
  type DatasourceDetail,
  type Engine,
  FIELD_EDITS,
  type Field,
  type FormValue,
  type Json,
  type Me,
  secretKeys,
  TABLE_EDITS,
  type TableMetadata,
} from "@novi/core";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { createQueryClient } from "../../src/api/queries.ts";
import { createAppRouter } from "../../src/app/router.tsx";
import { ToastProvider, TooltipProvider } from "../../src/ui/index.ts";
import { ENGINES } from "./engines.ts";

/**
 * The app at an address, over a Novi API held in memory: the real router,
 * shell, and pages, and answers that pass the real contracts (the client
 * checks each one).
 */

export const ADMIN_ID = "01a24000-0000-7000-8000-000000000001";
const COLLECTION_ID = "01a24000-0000-7000-8000-000000000002";
const NOW = "2026-12-05T10:00:00.000Z";

let counter = 100;
/** A fresh id in the shape the server makes. */
export function newId(): string {
  counter++;
  return `01a24000-0000-7000-8000-${String(counter).padStart(12, "0")}`;
}

export function me(isAdmin = true): Me {
  return {
    user: {
      id: ADMIN_ID,
      email: "ana@example.com",
      name: "Ana",
      attributes: {},
      personalCollectionId: COLLECTION_ID,
      lastSignInAt: null,
    },
    groups: [],
    isAdmin,
    can: {
      manageDataSources: isAdmin,
      managePeople: isAdmin,
      managePermissions: isAdmin,
      manageSettings: isAdmin,
    },
    sessionExpiresAt: "2026-12-12T10:00:00.000Z",
  };
}

/** What the fake answers: a status and a JSON body. */
export interface Answer {
  status: number;
  body: unknown;
}

export const ok = (body: unknown): Answer => ({ status: 200, body });
export const refuse = (status: number, code: string, message: string, details?: Json): Answer => ({
  status,
  body: { error: { code, message, ...(details === undefined ? {} : { details }) } },
});

/** One request the app sent. */
export interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

/** A field as sync found it, with nothing edited. */
export function field(name: string, overrides: Partial<Field> = {}): Field {
  return {
    id: newId(),
    name,
    displayName: name,
    description: null,
    databaseType: "INTEGER",
    baseType: "integer",
    semanticType: null,
    temporalStorage: null,
    position: 0,
    nullable: true,
    primaryKey: false,
    declaredPrimaryKey: false,
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
    active: true,
    edited: [],
    ...overrides,
  };
}

/** A table as sync found it, its fields placed in the order given. */
export function table(
  datasourceId: string,
  name: string,
  fields: Field[],
  overrides: Partial<TableMetadata> = {},
): TableMetadata {
  return {
    id: newId(),
    datasourceId,
    schema: null,
    name,
    displayName: name,
    description: null,
    kind: "table",
    visible: true,
    active: true,
    rowEstimate: null,
    partitionKey: [],
    sortKey: [],
    fields: fields.map((each, position) => ({ ...each, position })),
    access: { level: "query", rowsLimited: false },
    edited: [],
    ...overrides,
  };
}

/**
 * Novi's API in memory. Sources, tables, and fields change as the server's
 * would; a value put back returns to what the source was seeded with.
 */
export class FakeNovi {
  isAdmin = true;
  engines: Engine[] = ENGINES;
  sources = new Map<string, DatasourceDetail>();
  tables = new Map<string, TableMetadata[]>();
  /** What sync found, by table or field id, for putting values back. */
  private found = new Map<string, TableMetadata | Field>();
  calls: Call[] = [];
  /** Answers a connection test; a passing one by default. */
  test: (body: Record<string, unknown>) => Answer = () => ok({ version: "Engine 1.0" });
  /** Statuses a new source's sync goes through, one per time it is read. */
  syncSteps: DatasourceDetail["sync"]["status"][] = ["ok"];
  /** Answers the next change to a field instead of the fake, once each. */
  fieldFailures: Answer[] = [];

  /** Adds a source with its tables, as sync found them. */
  seed(detail: DatasourceDetail, tables: TableMetadata[] = []): void {
    this.sources.set(detail.id, { ...detail, tableCount: tables.length });
    this.tables.set(detail.id, tables);
    for (const each of tables) {
      this.found.set(each.id, structuredClone(each));
      for (const one of each.fields) this.found.set(one.id, structuredClone(one));
    }
  }

  /** The calls to one route, by method and path pattern. */
  callsTo(method: string, path: RegExp): Call[] {
    return this.calls.filter((call) => call.method === method && path.test(call.path));
  }

  fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://novi.test");
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    this.calls.push({ method, path: url.pathname, body });
    const answer = this.answer(method, url.pathname, body ?? {});
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "Content-Type": "application/json" },
    });
  });

  private answer(method: string, path: string, body: Record<string, unknown>): Answer {
    const route = `${method} ${path}`;
    if (route === "GET /api/v1/auth/status") {
      return ok({ setupRequired: false, signedIn: true, siteName: "Novi", methods: [] });
    }
    if (route === "GET /api/v1/me") return ok(me(this.isAdmin));
    const adminOnly = () => refuse(403, "forbidden", "Only administrators can do this.");
    if (route === "GET /api/v1/engines")
      return this.isAdmin ? ok({ engines: this.engines }) : adminOnly();
    if (route === "GET /api/v1/datasources") {
      return ok({
        datasources: [...this.sources.values()].map((detail) => summary(detail, this.isAdmin)),
      });
    }
    if (route === "POST /api/v1/datasources/test") return this.test(body);
    if (route === "POST /api/v1/datasources") return this.create(body);

    const source = /^\/api\/v1\/datasources\/([^/]+)(\/[a-z]+)?$/.exec(path);
    if (source?.[1]) {
      const id = source[1];
      const detail = this.sources.get(id);
      if (!detail) return refuse(404, "not-found", "There is no such data source.");
      if (!this.isAdmin && source[2] !== "/tables") return adminOnly();
      if (method === "GET" && source[2] === undefined) return ok(this.advanceSync(detail));
      if (method === "GET" && source[2] === "/tables")
        return ok({ datasourceId: id, tables: this.tables.get(id) ?? [] });
      if (method === "PATCH") return ok(this.update(detail, body));
      if (method === "DELETE") {
        this.sources.delete(id);
        return ok({ ok: true });
      }
      if (method === "POST" && source[2] === "/sync") {
        this.syncSteps = ["running", "ok"];
        const next = { ...detail, sync: { ...detail.sync, status: "pending" as const } };
        this.sources.set(id, next);
        return ok({ jobId: newId(), status: "queued" });
      }
    }
    const tableMatch = /^\/api\/v1\/tables\/([^/]+)$/.exec(path);
    if (method === "PATCH" && tableMatch?.[1]) return this.updateTable(tableMatch[1], body);
    const fieldMatch = /^\/api\/v1\/fields\/([^/]+)$/.exec(path);
    if (method === "PATCH" && fieldMatch?.[1]) {
      const failure = this.fieldFailures.shift();
      if (failure) return failure;
      return this.updateField(fieldMatch[1], body);
    }
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }

  private create(body: Record<string, unknown>): Answer {
    const engine = this.engines.find((candidate) => candidate.id === body.engine);
    if (!engine) return refuse(400, "invalid-request", "No such engine.", { field: "engine" });
    const settings = { ...(body.settings as FormValue) };
    const secrets: Record<string, { set: boolean }> = {};
    for (const key of secretKeys(engine.form)) {
      secrets[key] = { set: typeof settings[key] === "string" };
      delete settings[key];
    }
    const id = newId();
    const detail: DatasourceDetail = {
      id,
      name: String(body.name),
      description: typeof body.description === "string" ? body.description : null,
      engine: engine.id,
      engineName: engine.displayName,
      engineAvailable: true,
      access: { sourceLevel: "query", canQuery: true, canWriteNative: true },
      sync: {
        status: "pending",
        startedAt: null,
        lastSyncedAt: null,
        lastError: null,
        progress: null,
      },
      tableCount: 0,
      settings,
      settingsVersion: 1,
      secrets,
      timeZone: typeof body.timeZone === "string" ? body.timeZone : null,
      syncIntervalMinutes:
        typeof body.syncIntervalMinutes === "number" ? body.syncIntervalMinutes : 60,
      profiling: body.profiling !== false,
      schemas: null,
      capabilities: engine.capabilities,
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.sources.set(id, detail);
    this.tables.set(id, []);
    return ok(detail);
  }

  /** A source as read now: its sync moves one step each time it is read. */
  private advanceSync(detail: DatasourceDetail): DatasourceDetail {
    if (detail.sync.status !== "pending" && detail.sync.status !== "running") return detail;
    const status = this.syncSteps.shift() ?? "ok";
    const next: DatasourceDetail = {
      ...detail,
      sync: {
        status,
        startedAt: NOW,
        lastSyncedAt: status === "ok" ? NOW : detail.sync.lastSyncedAt,
        lastError: status === "failed" ? "The database refused the connection." : null,
        progress: null,
      },
      tableCount: status === "ok" ? 2 : detail.tableCount,
    };
    this.sources.set(detail.id, next);
    return { ...detail, sync: detail.sync };
  }

  private update(detail: DatasourceDetail, body: Record<string, unknown>): DatasourceDetail {
    const settings = body.settings as FormValue | undefined;
    const next: DatasourceDetail = {
      ...detail,
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(typeof body.profiling === "boolean" ? { profiling: body.profiling } : {}),
      ...(settings
        ? {
            settings: Object.fromEntries(
              Object.entries(settings).filter(([key]) => !(key in detail.secrets)),
            ),
            settingsVersion: detail.settingsVersion + 1,
          }
        : {}),
      updatedAt: NOW,
    };
    this.sources.set(detail.id, next);
    return next;
  }

  private findTable(id: string): TableMetadata | undefined {
    for (const list of this.tables.values()) {
      const found = list.find((candidate) => candidate.id === id);
      if (found) return found;
    }
    return undefined;
  }

  private replaceTable(next: TableMetadata): void {
    const list = this.tables.get(next.datasourceId) ?? [];
    this.tables.set(
      next.datasourceId,
      list.map((candidate) => (candidate.id === next.id ? next : candidate)),
    );
  }

  private updateTable(id: string, body: Record<string, unknown>): Answer {
    const current = this.findTable(id);
    const found = this.found.get(id) as TableMetadata | undefined;
    if (!current || !found) return refuse(404, "not-found", "There is no such table.");
    const reset = (body.reset as string[] | undefined) ?? [];
    const next: TableMetadata = { ...current };
    const edited = new Set(current.edited ?? []);
    for (const key of TABLE_EDITS) {
      if (reset.includes(key)) {
        Object.assign(next, { [key]: found[key] });
        edited.delete(key);
      } else if (body[key] !== undefined) {
        Object.assign(next, { [key]: body[key] });
        edited.add(key);
      }
    }
    next.edited = TABLE_EDITS.filter((key) => edited.has(key));
    this.replaceTable(next);
    return ok(next);
  }

  private updateField(id: string, body: Record<string, unknown>): Answer {
    for (const list of this.tables.values()) {
      for (const owner of list) {
        const current = owner.fields.find((candidate) => candidate.id === id);
        if (!current) continue;
        const found = this.found.get(id) as Field;
        const reset = (body.reset as string[] | undefined) ?? [];
        const next: Field = { ...current };
        const edited = new Set(current.edited ?? []);
        for (const key of FIELD_EDITS) {
          if (reset.includes(key)) {
            Object.assign(next, { [key]: found[key] });
            edited.delete(key);
          } else if (body[key] !== undefined) {
            const value =
              key === "foreignKey" && body[key] !== null
                ? { ...(body[key] as object), declaredBy: "admin" }
                : body[key];
            Object.assign(next, { [key]: value });
            edited.add(key);
          }
        }
        next.edited = FIELD_EDITS.filter((key) => edited.has(key));
        this.replaceTable({
          ...owner,
          fields: owner.fields.map((candidate) => (candidate.id === id ? next : candidate)),
        });
        return ok(next);
      }
    }
    return refuse(404, "not-found", "There is no such field.");
  }
}

function summary(detail: DatasourceDetail, isAdmin: boolean) {
  const {
    settings,
    settingsVersion,
    secrets,
    timeZone,
    syncIntervalMinutes,
    profiling,
    schemas,
    createdAt,
    updatedAt,
    tableCount,
    ...rest
  } = detail;
  return isAdmin ? { ...rest, tableCount } : rest;
}

/** A saved source of an engine of the fixture, synced, with no tables. */
export function savedSource(
  engine: Engine,
  overrides: Partial<DatasourceDetail> = {},
): DatasourceDetail {
  return {
    id: newId(),
    name: "Warehouse",
    description: null,
    engine: engine.id,
    engineName: engine.displayName,
    engineAvailable: true,
    access: { sourceLevel: "query", canQuery: true, canWriteNative: true },
    sync: { status: "ok", startedAt: NOW, lastSyncedAt: NOW, lastError: null, progress: null },
    tableCount: 0,
    settings: {},
    settingsVersion: 1,
    secrets: Object.fromEntries(secretKeys(engine.form).map((key) => [key, { set: false }])),
    timeZone: null,
    syncIntervalMinutes: 60,
    profiling: true,
    schemas: null,
    capabilities: engine.capabilities,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/** Opens the app at `path` over `api`. */
export function openApp(path: string, api: Pick<FakeNovi, "fetch">) {
  vi.stubGlobal("fetch", api.fetch);
  const queryClient = createQueryClient();
  // A failure is shown at once, not after the retries a real network deserves.
  queryClient.setDefaultOptions({
    queries: { ...queryClient.getDefaultOptions().queries, retry: false },
  });
  const router = createAppRouter(queryClient, {
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { ...view, router, queryClient };
}
