import {
  canListChoices,
  type DatasourceDetail,
  DEFAULT_CACHE_TTL_SECONDS,
  DEFAULT_COPY_LIMIT_GB,
  DEFAULT_INSTANCE_SETTINGS,
  datasourceRoutes,
  type Engine,
  FIELD_EDITS,
  type Field,
  FORM_CHOICE_LIMIT,
  type FormValue,
  fieldStateSchema,
  type Me,
  offeredFormList,
  sameFieldState,
  sameTableState,
  secretKeys,
  settingsForEveryone,
  TABLE_EDITS,
  type TableMetadata,
  tableStateSchema,
} from "@novi/core";
import { holdsTimes, keyMatch } from "@novi/query";
import { createMemoryHistory } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { onTestFinished, vi } from "vitest";
import { createNoviApp, NoviApp } from "../../src/app/create.tsx";
import { LIMITS } from "../files.ts";
import { tableFieldsAnswer, tableListAnswer } from "../tables.ts";
import { type Answer, type Call, ok, refuse, Wire } from "../wire.ts";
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
    delivery: false,
    sessionExpiresAt: "2026-12-12T10:00:00.000Z",
    signIn: { canChangePassword: true, password: true, providers: [], sessionProvider: null },
  };
}

export { type Answer, type Call, ok, refuse } from "../wire.ts";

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
    mainTime: null,
    fields: fields.map((each, position) => ({ ...each, position })),
    large: false,
    accessKey: "all",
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
  /** What the service can list with this account. */
  choices: string[] = [];
  /** The folders file sources may open files from, as the server's operator set them. */
  fileRoots: string[] = ["/data/files", "/mnt/shared"];
  /** The places on the server's machine its operator opened to synced sources (`NOVI_SYNC_LOOPBACK_HTTP`). */
  syncLoopback: string[] = [];
  sources = new Map<string, DatasourceDetail>();
  tables = new Map<string, TableMetadata[]>();
  tableParts: readonly number[] = [];
  /** What sync found, by table or field id, for putting values back. */
  private found = new Map<string, TableMetadata | Field>();
  /** The network to the fake: holds answers, fails requests, records calls (see `wire.ts`). */
  readonly wire = new Wire(
    (call) => this.tableAnswer(call) ?? this.answer(call.method, call.path, call.body ?? {}),
  );
  readonly fetch = this.wire.fetch;
  /** Answers a connection test; a passing one by default. */
  test: (body: Record<string, unknown>) => Answer = () => ok({ version: "Engine 1.0" });
  /**
   * What a source's sync goes through while it is followed, one step per
   * time it is read: a status, or the whole state (to say what it has read).
   */
  syncSteps: (DatasourceDetail["sync"]["status"] | DatasourceDetail["sync"])[] = ["ok"];
  /** Answers the next change to a field instead of the fake, once each. */
  fieldFailures: Answer[] = [];
  /** The zone reports are in, as the instance's settings give it. */
  reportTimeZone = "UTC";

  get calls(): Call[] {
    return this.wire.calls;
  }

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
    return this.wire.callsTo(method, path);
  }

  private withIssues(table: TableMetadata) {
    const tables = this.tables.get(table.datasourceId) ?? [];
    const types = this.sources.get(table.datasourceId)?.keyTypes;
    const fields = table.fields
      .filter((field) => {
        const key = field.foreignKey;
        if (!key) return false;
        const target = tables
          .find((t) => t.schema === key.schema && t.name === key.table)
          ?.fields.find((f) => f.name === key.column);
        return !target || !keyMatch(field, target, types);
      })
      .map((f) => f.id);
    return fields.length ? { ...table, keyIssues: { fields, hidden: 0 } } : table;
  }

  /**
   * A source's tables as the server lists and reads them (see `tables.ts`),
   * and one table read by its id; undefined for any other route.
   */
  private tableAnswer(call: Call): Answer | undefined {
    const listed = /^\/api\/v1\/datasources\/([^/]+)\/table-list$/.exec(call.path)?.[1];
    const read = /^\/api\/v1\/datasources\/([^/]+)\/tables\/fields$/.exec(call.path)?.[1];
    const byId = /^\/api\/v1\/tables\/([^/]+)$/.exec(call.path)?.[1];
    if (call.method === "GET" && listed) {
      if (!this.sources.has(listed))
        return refuse(404, "not-found", "There is no such data source.");
      const tables = this.tables.get(listed) ?? [];

      const items =
        call.query?.get("checkKeys") !== "true"
          ? tables
          : tables.map((table) => this.withIssues(table));
      return tableListAnswer(items, call, { sizes: this.tableParts });
    }
    if (call.method === "POST" && read) {
      if (!this.sources.has(read)) return refuse(404, "not-found", "There is no such data source.");
      return tableFieldsAnswer(this.tables.get(read) ?? [], call.body);
    }
    if (call.method === "GET" && byId) {
      const table = this.findTable(byId);
      return table?.active && table.access.level !== "none"
        ? ok(this.withIssues(table))
        : refuse(404, "not-found", "There is no such table, or you do not have access to it.");
    }
    return undefined;
  }

  /** Another administrator's save of a source, as the server would take it. */
  changeElsewhere(id: string, body: Record<string, unknown>): Answer {
    const detail = this.sources.get(id);
    if (!detail) throw new Error(`No source ${id}`);
    return this.change(detail, {
      ...body,
      settingsVersion: detail.settingsVersion,
      revision: detail.revision,
    });
  }

  private answer(method: string, path: string, body: Record<string, unknown>): Answer {
    const route = `${method} ${path}`;
    if (route === "GET /api/v1/auth/status") {
      return ok({ setupRequired: false, signedIn: true, siteName: "Novi", methods: [] });
    }
    if (route === "GET /api/v1/me") return ok(me(this.isAdmin));
    if (route === "GET /api/v1/settings") {
      return ok(
        settingsForEveryone({
          ...DEFAULT_INSTANCE_SETTINGS,
          reportTimeZone: this.reportTimeZone,
          revision: 0,
          limits: LIMITS,
        }),
      );
    }
    const adminOnly = () => refuse(403, "forbidden", "Only administrators can do this.");
    if (route === "GET /api/v1/engines")
      return this.isAdmin
        ? ok({ engines: this.engines, fileRoots: this.fileRoots, syncLoopback: this.syncLoopback })
        : adminOnly();
    if (route === "GET /api/v1/question-data") return ok({ any: this.sources.size > 0 });
    if (route === "GET /api/v1/datasources") {
      return ok({
        datasources: [...this.sources.values()].map((detail) => summary(detail, this.isAdmin)),
      });
    }
    if (route === "POST /api/v1/forms/choices") {
      if (!this.isAdmin) return adminOnly();
      const invalid = () => refuse(400, "invalid-request", "This form cannot list those names.");
      const parsed = datasourceRoutes.choices.body?.safeParse(body);
      if (!parsed?.success) return invalid();
      const { owner, list, settings, search } = parsed.data;
      if (owner.kind !== "datasource") return invalid();
      const engine = this.engines.find((item) => item.id === owner.engine);
      if (!engine) return invalid();
      const saved = owner.saved ? this.sources.get(owner.saved.id) : undefined;
      if (owner.saved) {
        if (!saved) return refuse(404, "not-found", "There is no such data source.");
        if (saved.engine !== engine.id) return invalid();
        if (saved.settingsVersion !== owner.saved.revision)
          return refuse(409, "conflict", "The connection changed. Open the data source again.");
      }
      const controls = engine.form.sections.flatMap((section) => section.controls);
      if (Object.keys(settings).some((key) => !controls.some((control) => control.key === key)))
        return invalid();
      const offered = offeredFormList(engine.form, list, settings, engine.schemaChoices);
      if (!offered || !canListChoices(engine.form, offered, settings, saved?.secrets))
        return invalid();
      const matches = this.choices.filter((name) =>
        name.toLowerCase().includes(search.toLowerCase()),
      );
      return ok({
        choices: matches.slice(0, FORM_CHOICE_LIMIT),
        more: Math.max(0, matches.length - FORM_CHOICE_LIMIT),
      });
    }
    if (route === "POST /api/v1/datasources/test") return this.test(body);
    if (route === "POST /api/v1/datasources") return this.create(body);

    // Stopping a sync: only a source Novi copies has one to stop, as the server says.
    const stopping = /^\/api\/v1\/datasources\/([^/]+)\/sync\/stop$/.exec(path);
    if (method === "POST" && stopping?.[1]) {
      const detail = this.sources.get(stopping[1]);
      if (!detail) return refuse(404, "not-found", "There is no such data source.");
      if (!this.isAdmin) return adminOnly();
      if (detail.copy === null) {
        return refuse(
          400,
          "unsupported",
          "Only the sync of a data source Novi copies can be stopped.",
        );
      }
      const { job, ...sync } = detail.sync;
      if (sync.status === "pending" || sync.status === "running" || job !== undefined) {
        this.syncSteps = [
          {
            ...sync,
            status: "incomplete",
            progress: {
              tables: 0,
              schemas: 0,
              through: null,
              stoppedBy: "requested",
              rows: detail.sync.progress?.rows ?? 0,
            },
            lastError: "Stopped. Questions read the copy before until it finishes.",
          },
        ];
        this.sources.set(detail.id, { ...detail, copy: { ...detail.copy, stopping: true } });
      }
      return ok({ ok: true });
    }
    // Starting a copy over: only a source Novi copies has one, whatever state it is in.
    const startingOver = /^\/api\/v1\/datasources\/([^/]+)\/copy\/start-over$/.exec(path);
    if (method === "POST" && startingOver?.[1]) {
      const detail = this.sources.get(startingOver[1]);
      if (!detail) return refuse(404, "not-found", "There is no such data source.");
      if (!this.isAdmin) return adminOnly();
      if (detail.copy === null) {
        return refuse(
          400,
          "unsupported",
          "Only a data source Novi copies has a copy to start over.",
        );
      }
      this.syncSteps = ["running", "ok"];
      this.sources.set(detail.id, {
        ...detail,
        sync: { ...detail.sync, status: "pending", lastError: null, progress: null },
        copy: { ...detail.copy, asOf: null, bytes: null, stopping: false, waitUntil: null },
      });
      return ok({ ok: true });
    }
    const source = /^\/api\/v1\/datasources\/([^/]+)(\/[a-z]+)?$/.exec(path);
    if (source?.[1]) {
      const id = source[1];
      const detail = this.sources.get(id);
      if (!detail) return refuse(404, "not-found", "There is no such data source.");
      if (!this.isAdmin) return adminOnly();
      if (method === "GET" && source[2] === undefined) return ok(this.advanceSync(detail));
      if (method === "PATCH") return this.change(detail, body);
      if (method === "DELETE") {
        this.sources.delete(id);
        return ok({ ok: true });
      }
      if (method === "POST" && source[2] === "/sync") {
        this.syncSteps = ["running", "ok"];
        // Where the source stands is the last sync's until a server begins this one.
        this.sources.set(id, { ...detail, sync: { ...detail.sync, job: "queued" } });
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
    const invalid = refusedBody(datasourceRoutes.create.body?.safeParse(body));
    if (invalid) return invalid;
    const least = engine.synced?.minIntervalMinutes;
    if (
      least !== undefined &&
      typeof body.syncIntervalMinutes === "number" &&
      body.syncIntervalMinutes < least
    ) {
      return refuse(400, "invalid-request", `Syncs at most every ${least} minutes.`, {
        field: "syncIntervalMinutes",
      });
    }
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
      revision: 1,
      secrets,
      timeZone: typeof body.timeZone === "string" ? body.timeZone : null,
      syncIntervalMinutes:
        typeof body.syncIntervalMinutes === "number"
          ? body.syncIntervalMinutes
          : (engine.synced?.defaultIntervalMinutes ?? 60),
      profiling: body.profiling !== false,
      schemas: Array.isArray(body.schemas) ? (body.schemas as string[]) : null,
      statementLimit: typeof body.statementLimit === "number" ? body.statementLimit : null,
      defaultStatementLimit: engine.defaultStatementLimit,
      cacheTtlSeconds:
        body.cacheTtlSeconds === undefined
          ? DEFAULT_CACHE_TTL_SECONDS
          : (body.cacheTtlSeconds as number | null),
      copyLimitGb: engine.synced
        ? typeof body.copyLimitGb === "number"
          ? body.copyLimitGb
          : DEFAULT_COPY_LIMIT_GB
        : null,
      copy: engine.synced
        ? { asOf: null, bytes: null, lastRun: null, stopping: false, waitUntil: null }
        : null,
      capabilities: engine.capabilities,
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.sources.set(id, detail);
    this.tables.set(id, []);
    return ok(detail);
  }

  /**
   * A source as read now: while its sync is waiting, running, or will be
   * continued by the server, it moves one step each time it is read.
   */
  private advanceSync(detail: DatasourceDetail): DatasourceDetail {
    const { status, progress, job } = detail.sync;
    const continues =
      status === "incomplete" &&
      (progress?.stoppedBy === "time-limit" || progress?.stoppedBy === "stopped");
    if (status !== "pending" && status !== "running" && !continues && job === undefined)
      return detail;
    const step = this.syncSteps.shift() ?? "ok";
    const sync: DatasourceDetail["sync"] =
      typeof step === "string"
        ? {
            status: step,
            startedAt: NOW,
            lastSyncedAt: step === "ok" ? NOW : detail.sync.lastSyncedAt,
            lastError: step === "failed" ? "The database refused the connection." : null,
            progress: step === "ok" || step === "failed" ? null : detail.sync.progress,
            ...(step === "running" ? { job: "running" } : {}),
          }
        : step;
    const ended = sync.status !== "pending" && sync.status !== "running" && sync.job === undefined;
    const next: DatasourceDetail = {
      ...detail,
      sync,
      tableCount: sync.status === "ok" ? Math.max(2, detail.tableCount ?? 0) : detail.tableCount,
      copy:
        detail.copy === null || !ended
          ? detail.copy
          : {
              ...detail.copy,
              stopping: false,
              ...(sync.status === "ok" ? { asOf: NOW } : {}),
            },
    };
    this.sources.set(detail.id, next);
    return { ...detail, sync: detail.sync };
  }

  /**
   * A change to a source, as the server makes it: only the fields given; a
   * change to the connection (its settings, or a different time zone) must
   * name the revision it was based on, and one based on an older revision
   * is refused; a secret left out keeps its value, and one set to null is
   * cleared.
   */
  private change(detail: DatasourceDetail, body: Record<string, unknown>): Answer {
    const engine = this.engines.find((candidate) => candidate.id === detail.engine);
    if (!engine) return refuse(400, "invalid-request", "No such engine.");
    const invalid = refusedBody(datasourceRoutes.update.body?.safeParse(body));
    if (invalid) return invalid;
    const settings = body.settings as FormValue | undefined;
    const timeZoneChanged = body.timeZone !== undefined && body.timeZone !== detail.timeZone;
    const changesConnection = settings !== undefined || timeZoneChanged;
    if (changesConnection) {
      if (body.settingsVersion === undefined) {
        return refuse(
          400,
          "invalid-request",
          "A change to the connection must say which revision of it it is based on (settingsVersion).",
          { field: "settingsVersion" },
        );
      }
      if (body.settingsVersion !== detail.settingsVersion) {
        return refuse(
          409,
          "conflict",
          "Someone changed this data source's connection while you were editing. Reload it and make your changes again.",
        );
      }
    }
    const changesProperties = DATASOURCE_PROPERTIES.some((key) => body[key] !== undefined);
    if (changesProperties) {
      if (body.revision === undefined) {
        return refuse(
          400,
          "invalid-request",
          "A change to a data source must say which revision of it it is based on (revision).",
          { field: "revision" },
        );
      }
      if (body.revision !== detail.revision) {
        return refuse(
          409,
          "conflict",
          "Someone changed this data source while you were editing. Reload it and make your changes again.",
        );
      }
    }
    if (body.copyLimitGb !== undefined && body.copyLimitGb !== null && !engine.synced) {
      return refuse(
        400,
        "invalid-request",
        "Only a data source Novi copies has a copy to limit; a database is read where it is.",
        { field: "copyLimitGb" },
      );
    }
    const schemasChanged =
      body.schemas !== undefined && JSON.stringify(body.schemas) !== JSON.stringify(detail.schemas);
    if (schemasChanged && body.schemas !== null && !engine.capabilities.schemas) {
      return refuse(
        400,
        "invalid-request",
        `${engine.displayName} has no schemas to choose from: Novi reads all of its tables.`,
        { field: "schemas" },
      );
    }
    const secrets = { ...detail.secrets };
    let stored = detail.settings;
    if (settings) {
      const keys = new Set(secretKeys(engine.form));
      stored = Object.fromEntries(Object.entries(settings).filter(([key]) => !keys.has(key)));
      for (const key of keys) {
        if (settings[key] === null) secrets[key] = { set: false };
        else if (typeof settings[key] === "string") secrets[key] = { set: true };
      }
    }
    const next: DatasourceDetail = {
      ...detail,
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(typeof body.profiling === "boolean" ? { profiling: body.profiling } : {}),
      ...(typeof body.syncIntervalMinutes === "number"
        ? { syncIntervalMinutes: body.syncIntervalMinutes }
        : {}),
      ...(body.timeZone !== undefined ? { timeZone: body.timeZone as string | null } : {}),
      ...(body.schemas !== undefined ? { schemas: body.schemas as string[] | null } : {}),
      ...(body.statementLimit !== undefined
        ? { statementLimit: body.statementLimit as number | null }
        : {}),
      ...(body.cacheTtlSeconds !== undefined
        ? { cacheTtlSeconds: body.cacheTtlSeconds as number | null }
        : {}),
      ...(body.copyLimitGb !== undefined
        ? { copyLimitGb: (body.copyLimitGb as number | null) ?? DEFAULT_COPY_LIMIT_GB }
        : {}),
      settings: stored,
      secrets,
      settingsVersion: changesConnection ? detail.settingsVersion + 1 : detail.settingsVersion,
      revision: changesProperties ? detail.revision + 1 : detail.revision,
      // A new connection or other schemas start a sync.
      ...(changesConnection || schemasChanged
        ? { sync: { ...detail.sync, status: "pending" as const, progress: null } }
        : {}),
      updatedAt: NOW,
    };
    this.sources.set(detail.id, next);
    return ok(next);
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

  /** Another administrator's save of a table, as the server would take it. */
  changeTableElsewhere(id: string, body: Record<string, unknown>): Answer {
    return this.updateTable(id, {
      ...body,
      expected: tableStateSchema.parse(this.findTable(id)),
    });
  }

  private updateTable(id: string, body: Record<string, unknown>): Answer {
    const current = this.findTable(id);
    const found = this.found.get(id) as TableMetadata | undefined;
    if (!current || !found) return refuse(404, "not-found", "There is no such table.");
    const expected = tableStateSchema.safeParse(body.expected);
    if (!expected.success) return refuse(400, "invalid-request", "Include the table you read.");
    if (!sameTableState(tableStateSchema.parse(current), expected.data))
      return refuse(
        409,
        "conflict",
        "This table changed. Check the saved values before saving again.",
        { current: tableStateSchema.parse(current) },
      );
    if (typeof body.mainTime === "string") {
      const time = current.fields.find((each) => each.name === body.mainTime && each.active);
      if (!time) {
        return refuse(
          400,
          "invalid-request",
          `${current.displayName} has no field ${body.mainTime}. Choose a field that holds dates or times.`,
        );
      }
      if (!holdsTimes(time)) {
        return refuse(
          400,
          "invalid-request",
          `${time.displayName} does not hold dates or times. Choose a field that does, or say how this one stores times first.`,
        );
      }
    }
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
        const expected = fieldStateSchema.safeParse(body.expected);
        if (!expected.success) return refuse(400, "invalid-request", "Include the field you read.");
        if (!sameFieldState(current, expected.data))
          return refuse(
            409,
            "conflict",
            "This field changed. Check the saved values before saving again.",
            { current: fieldStateSchema.parse(current) },
          );
        const found = this.found.get(id) as Field;
        const reset = (body.reset as string[] | undefined) ?? [];
        // As the server: a key is saved only to a column the source has that holds the same kind of value.
        const key = body.foreignKey as
          | { schema: string | null; table: string; column: string }
          | null
          | undefined;
        if (key) {
          const table = list.find((each) => each.schema === key.schema && each.name === key.table);
          const column = table?.fields.find((each) => each.name === key.column);
          if (!table || !column) {
            return refuse(
              400,
              "invalid-request",
              `${current.displayName} cannot refer to ${key.table} → ${key.column}. Choose a column this data source has.`,
            );
          }
          if (!keyMatch(current, column, this.sources.get(owner.datasourceId)?.keyTypes)) {
            return refuse(
              400,
              "invalid-request",
              `${current.displayName} cannot refer to ${table.displayName} · ${column.displayName}. Their stored values cannot be matched exactly. Choose another column.`,
            );
          }
        }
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

/** A body the route's own contract refuses, refused as the server refuses it; null for one it takes. */
function refusedBody(
  parsed:
    | { success: true }
    | { success: false; error: { issues: { message: string; path: PropertyKey[] }[] } }
    | undefined,
): Answer | null {
  if (parsed === undefined || parsed.success) return null;
  const issue = parsed.error.issues[0];
  const path = `body.${issue?.path.join(".") ?? ""}`;
  return refuse(
    400,
    "invalid-request",
    `The request is not valid: ${issue?.message ?? "see the contract"} (${path}).`,
    { issues: [{ path, message: issue?.message ?? "" }] },
  );
}

/** A data source's properties under its `revision`, as the server has them: all but the connection. */
const DATASOURCE_PROPERTIES = [
  "name",
  "description",
  "syncIntervalMinutes",
  "profiling",
  "schemas",
  "statementLimit",
  "cacheTtlSeconds",
  "copyLimitGb",
] as const;

function summary(detail: DatasourceDetail, isAdmin: boolean) {
  const {
    settings,
    settingsVersion,
    revision,
    secrets,
    syncIntervalMinutes,
    profiling,
    schemas,
    statementLimit,
    defaultStatementLimit,
    cacheTtlSeconds,
    copyLimitGb,
    copy,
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
    keyTypes: engine.keyTypes,
    engineAvailable: true,
    access: { sourceLevel: "query", canQuery: true, canWriteNative: true },
    sync: { status: "ok", startedAt: NOW, lastSyncedAt: NOW, lastError: null, progress: null },
    tableCount: 0,
    settings: {},
    settingsVersion: 1,
    revision: 1,
    secrets: Object.fromEntries(secretKeys(engine.form).map((key) => [key, { set: false }])),
    timeZone: null,
    syncIntervalMinutes: 60,
    profiling: true,
    schemas: null,
    statementLimit: null,
    defaultStatementLimit: engine.defaultStatementLimit,
    cacheTtlSeconds: null,
    copyLimitGb: engine.synced ? DEFAULT_COPY_LIMIT_GB : null,
    copy: null,
    capabilities: engine.capabilities,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

/** Opens the app at `path` over `api`. */
export function openApp(
  path: string,
  api: Pick<FakeNovi, "fetch">,
  wrap = (page: ReactNode) => page,
) {
  vi.stubGlobal("fetch", api.fetch);
  const app = createNoviApp({
    history: createMemoryHistory({ initialEntries: [path] }),
    // A failure is shown at once, not after the retries a real network deserves.
    retry: false,
  });
  onTestFinished(() => app.close());
  const view = render(wrap(<NoviApp app={app} />));
  return { ...view, router: app.router(), queryClient: app.queryClient() };
}
