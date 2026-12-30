import type { Connection, Driver } from "@novi/connectors";
import {
  type DatasourceDetail,
  type DatasourceSummary,
  DEFAULT_CACHE_TTL_SECONDS,
  DEFAULT_COPY_LIMIT_GB,
  type Engine,
  type EngineLanguage,
  type FormValue,
  isNoviError,
  JOIN_STRATEGIES,
  NoviError,
  newId,
  type SecretStates,
  type SourceLanguage,
  type SyncRequest,
  type SyncState,
} from "@novi/core";
import { and, asc, count, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import { writeInitialGrant } from "../access/grants.ts";
import { inIds, inTexts } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import { dataSources, fields as fieldRows, jobs, storedResults, tables } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { type EngineDefinition, engineLanguages } from "../engines.ts";
import { functionsOf } from "../pipeline/pipeline.ts";
import { DEFAULT_STATEMENT_LIMIT } from "../pipeline/shares.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { datasourceSecret, wordsOf } from "./connections.ts";
import {
  checkFormValue,
  refuseLostSecrets,
  savedSecrets,
  secretControlKeys,
  splitSecrets,
} from "./forms.ts";
import { queueSync, syncKey } from "./sync.ts";
import { copyState, readFilesAgain, startCopyOver, stopCopySync, syncAgain } from "./synced.ts";

/**
 * Data sources: adding, changing, and removing them (administrators), and
 * trying their connections. Secret settings are sealed by the secret box,
 * bound to the source and the setting, and never leave the server again:
 * responses say only whether each is set.
 */

type SourceRow = typeof dataSources.$inferSelect;

const NOT_FOUND = "There is no such data source.";

/** How long a connection test may take before it is reported as unreachable. */
const TEST_TIMEOUT_MS = 30_000;

/** An engine as the admin screens see it. */
function describeEngine(engine: EngineDefinition): Engine {
  const { driver, synced } = engine;
  return {
    id: driver.id,
    displayName: driver.displayName,
    experimental: driver.experimental,
    form: driver.form,
    ...(driver.schemaChoices ? { schemaChoices: driver.schemaChoices } : {}),
    capabilities: driver.capabilities,
    keyTypes: engine.dialect?.keyTypes,
    defaultStatementLimit: driver.defaultStatementLimit,
    languages: describeLanguages(engine),
    ...(synced
      ? { synced: { ...synced.limits, ...(synced.managedFiles ? { managedFiles: true } : {}) } }
      : {}),
  };
}

/** The languages an engine's questions may be written in, as people see them. */
function describeLanguages(engine: EngineDefinition): EngineLanguage[] {
  if (!engine.driver.capabilities.native) return [];
  return engineLanguages(engine).map((language) => ({
    id: language.id,
    displayName: language.displayName,
  }));
}

/**
 * The languages a data source's questions may be written in, as the editor
 * reads them, from the engine's declaration: how each is written, and
 * whether it is the engine's SQL (the one with a dialect), whose questions
 * alone take field filters and may be built on.
 */
function sourceLanguages(engine: EngineDefinition): SourceLanguage[] {
  if (!engine.driver.capabilities.native) return [];
  return engineLanguages(engine).map((language) => ({
    id: language.id,
    displayName: language.displayName,
    syntax: language.syntax,
    sql: language.dialect !== undefined,
  }));
}

export function listEngines(services: Pick<Services, "engines">): Engine[] {
  return services.engines.list().map(describeEngine);
}

/**
 * Refuses a sync interval shorter than a synced source's service allows;
 * databases take any the route allows.
 */
function checkInterval(engine: EngineDefinition | undefined, minutes: number | undefined): void {
  const least = engine?.synced?.limits.minIntervalMinutes;
  if (minutes === undefined || least === undefined || minutes >= least) return;
  throw new NoviError(
    "invalid-request",
    `${engine?.driver.displayName ?? "This data source"} syncs at most every ${least} minutes, so that its sync does not use up the account's allowance of requests.`,
    { details: { field: "syncIntervalMinutes" } },
  );
}

/** Refuses a largest copy for a database, which keeps no copy. */
function checkCopyLimit(
  engine: EngineDefinition | undefined,
  limit: number | null | undefined,
): void {
  if (limit === undefined || limit === null || engine?.synced !== undefined) return;
  throw new NoviError(
    "invalid-request",
    "Only a data source Novi copies has a copy to limit; a database is read where it is.",
    { details: { field: "copyLimitGb" } },
  );
}

function requireDriver(services: Pick<Services, "engines">, engine: string): Driver {
  const driver = services.engines.get(engine)?.driver;
  if (!driver) {
    throw new NoviError("invalid-request", `This server has no engine "${engine}".`, {
      details: { field: "engine" },
    });
  }
  return driver;
}

async function loadSource(services: Pick<Services, "db">, id: string): Promise<SourceRow> {
  const [row] = await services.db.select().from(dataSources).where(eq(dataSources.id, id));
  if (!row) throw new NoviError("not-found", NOT_FOUND);
  return row;
}

/**
 * Where a source's sync stands, for someone who administers it, or not.
 * Why a sync failed is in its driver's words, which say where the source
 * is (a host and port, a file); how far it got names its tables. Those are
 * for administrators: anyone else gets the state alone.
 */
function syncState(
  services: Pick<Services, "secrets">,
  row: SourceRow,
  administers: boolean,
  job: SyncState["job"],
): SyncState {
  return {
    status: row.syncStatus,
    startedAt: row.syncStartedAt?.toISOString() ?? null,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    lastError: administers ? row.lastSyncError : null,
    progress: administers ? toldProgress(services, row) : null,
    ...(administers && job !== undefined ? { job } : {}),
  };
}

/**
 * How far a sync got, as it is told: the place it stands at is kept with
 * the exact names it goes on from, which the source gave (`wordsOf`).
 */
function toldProgress(services: Pick<Services, "secrets">, row: SourceRow): SyncState["progress"] {
  const progress = row.syncProgress;
  if (progress === null || progress.through === null) return progress;
  const { schema, name } = progress.through;
  try {
    const said = wordsOf(services.secrets, row);
    const through = { schema: schema === null ? null : said(schema), name: said(name) };
    return { ...progress, through };
  } catch {
    // Secrets this server cannot open: whether the names hold one is not known.
    return { ...progress, through: null };
  }
}

/** Where each sync job that has not ended stands, by its source's `syncKey`. */
type SyncJobs = ReadonlyMap<string, NonNullable<SyncState["job"]>>;

/**
 * The sync jobs that have not ended, of every source or of `id`, for an
 * administrator; none for anyone else. A server takes a job before it says
 * so on the source, and says how the sync went there before it ends the
 * job, so this is read before the sources are: a source read after a job
 * that has ended is as that job left it.
 */
async function syncJobs(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  id?: string,
): Promise<SyncJobs> {
  const found: Map<string, NonNullable<SyncState["job"]>> = new Map();
  if (!checker.isAdmin) return found;
  const rows = await services.db
    .select({ key: jobs.dedupeKey, status: jobs.status })
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, "sync"),
        inTexts(jobs.status, ["queued", "running"]),
        id === undefined ? undefined : eq(jobs.dedupeKey, syncKey(id)),
      ),
    );
  for (const { key, status } of rows) {
    if (key !== null && (status === "queued" || status === "running")) found.set(key, status);
  }
  return found;
}

/** How many active tables each source has, for administrators' summaries; none for anyone else. */
async function tableCounts(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  ids: readonly string[],
): Promise<Map<string, number>> {
  if (!checker.isAdmin || ids.length === 0) return new Map();
  const rows = await services.db
    .select({ datasourceId: tables.datasourceId, tables: count() })
    .from(tables)
    .where(and(inIds(tables.datasourceId, [...ids]), eq(tables.active, true)))
    .groupBy(tables.datasourceId);
  return new Map(rows.map((row) => [row.datasourceId, row.tables]));
}

/** Whether the subject may build questions on some of a source, so far as their grants say. */
export const queriesSource = async (checker: AccessChecker, id: string): Promise<boolean> =>
  checker.isAdmin || (await checker.dataGrants(id)).grants.some((grant) => grant.level === "query");

async function summarize(
  services: Pick<Services, "engines" | "pipeline" | "secrets">,
  checker: AccessChecker,
  row: SourceRow,
  known: { tables: ReadonlyMap<string, number>; syncs: SyncJobs },
): Promise<DatasourceSummary> {
  const engine = services.engines.get(row.engine);
  const driver = engine?.driver;
  const combining = services.engines.combining();
  const source = await checker.sourceAccess(row.id);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    engine: row.engine,
    engineName: driver?.displayName ?? row.engine,
    engineAvailable: driver !== undefined,
    timeZone: row.timeZone,
    access: {
      sourceLevel: source.level,
      canQuery: await queriesSource(checker, row.id),
      canWriteNative: source.native,
    },
    sync: syncState(services, row, checker.isAdmin, known.syncs.get(syncKey(row.id))),
    capabilities: driver?.capabilities ?? null,
    keyTypes: engine?.dialect?.keyTypes ?? [],
    ...(engine?.dialect
      ? {
          ...functionsOf(services.pipeline, engine.dialect),
          ...(combining ? combinesOf(functionsOf(services.pipeline, combining.dialect)) : {}),
          joinStrategies: JOIN_STRATEGIES.filter((strategy) =>
            engine.dialect?.joinStrategies.has(strategy),
          ),
        }
      : {}),
    ...(engine ? { languages: sourceLanguages(engine) } : {}),
    ...(checker.isAdmin ? { tableCount: known.tables.get(row.id) ?? 0 } : {}),
  };
}

/** What the engine that combines data sources can run, as a data source's description says it. */
const combinesOf = ({ functions, functionsWithheld }: ReturnType<typeof functionsOf>) => ({
  combines: functions,
  ...(functionsWithheld ? { combinesWithheld: functionsWithheld } : {}),
});

/** Each saved secret of a source that `given`, a form's new settings, leaves alone. */
const secretStates = (
  services: Pick<Services, "secrets">,
  row: Pick<SourceRow, "id" | "secrets">,
  given?: FormValue,
): SecretStates =>
  savedSecrets(services.secrets, row.secrets, (key) => datasourceSecret(row.id, key), given);

function detail(
  services: Pick<Services, "engines" | "secrets">,
  summary: DatasourceSummary,
  row: SourceRow,
  copy: DatasourceDetail["copy"],
): DatasourceDetail {
  const driver = services.engines.get(row.engine)?.driver;
  const secretKeys = new Set([
    ...(driver ? secretControlKeys(driver.form) : []),
    ...Object.keys(row.secrets),
  ]);
  return {
    ...summary,
    settings: row.settings,
    settingsVersion: row.settingsVersion,
    revision: row.revision,
    secrets: {
      ...Object.fromEntries([...secretKeys].map((key) => [key, { set: false }])),
      ...secretStates(services, row),
    },
    syncIntervalMinutes: row.syncIntervalMinutes,
    copyLimitGb:
      services.engines.get(row.engine)?.synced === undefined
        ? null
        : (row.copyLimitGb ?? DEFAULT_COPY_LIMIT_GB),
    profiling: row.profiling,
    schemas: row.schemas,
    statementLimit: row.statementLimit,
    defaultStatementLimit: driver?.defaultStatementLimit ?? DEFAULT_STATEMENT_LIMIT,
    cacheTtlSeconds: row.cacheTtlSeconds,
    copy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function describeDatasource(
  services: Services,
  checker: AccessChecker,
  id: string,
): Promise<DatasourceDetail> {
  const syncs = await syncJobs(services, checker, id);
  const row = await loadSource(services, id);
  const summary = await summarize(services, checker, row, {
    syncs,
    tables: await tableCounts(services, checker, [id]),
  });
  const copy = await copyState(services, id, services.syncedKinds.get(row.engine));
  return detail(services, summary, row, copy);
}

/** The sources the subject may use: any grant above `none` (administrators: all). */
export async function listDatasources(
  services: Pick<Services, "engines" | "db" | "pipeline" | "secrets">,
  checker: AccessChecker,
): Promise<DatasourceSummary[]> {
  const syncs = await syncJobs(services, checker);
  const rows = await services.db.select().from(dataSources).orderBy(asc(dataSources.name));
  const known = {
    syncs,
    tables: await tableCounts(
      services,
      checker,
      rows.map((row) => row.id),
    ),
  };
  await checker.loadDataGrants(rows.map((row) => row.id));
  const out: DatasourceSummary[] = [];
  for (const row of rows) {
    if (!(await checker.hasAnyDataAccess(row.id))) continue;
    out.push(await summarize(services, checker, row, known));
  }
  return out;
}

const nameTaken = (name: string) =>
  new NoviError("conflict", `A data source named "${name}" already exists.`, {
    details: { field: "name" },
  });

/** Refuses a choice of schemas for an engine whose tables live in none. */
function checkSchemas(driver: Driver, schemas: readonly string[] | null | undefined): void {
  if (schemas !== null && schemas !== undefined && !driver.capabilities.schemas) {
    throw new NoviError(
      "invalid-request",
      `${driver.displayName} has no schemas to choose from: Novi reads all of its tables.`,
      { details: { field: "schemas" } },
    );
  }
}

/** Seals each secret for this source and setting; null clears one. */
function sealSecrets(
  services: Pick<Services, "secrets">,
  id: string,
  current: Record<string, string>,
  changes: Record<string, string | null>,
): Record<string, string> {
  const sealed = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete sealed[key];
    else sealed[key] = services.secrets.seal(value, datasourceSecret(id, key));
  }
  return sealed;
}

export async function createDatasource(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  input: {
    name: string;
    description?: string | null;
    engine: string;
    settings: FormValue;
    timeZone?: string | null;
    syncIntervalMinutes?: number;
    copyLimitGb?: number | null;
    profiling?: boolean;
    schemas?: string[] | null;
    statementLimit?: number | null;
    cacheTtlSeconds?: number | null;
    access: "query" | "view" | "none";
  },
): Promise<DatasourceDetail> {
  const driver = requireDriver(services, input.engine);
  const engine = services.engines.get(input.engine);
  if (engine?.synced?.managedFiles)
    throw new NoviError(
      "invalid-request",
      "Choose Upload a file to add a table to this data source.",
    );
  checkFormValue(driver.form, input.settings);
  checkSchemas(driver, input.schemas);
  checkInterval(engine, input.syncIntervalMinutes);
  checkCopyLimit(engine, input.copyLimitGb);
  const { settings, secrets } = splitSecrets(driver.form, input.settings);
  const now = services.clock.now();
  const id = newId(now.getTime());
  await transaction(services.db, async (tx) => {
    try {
      await tx.insert(dataSources).values({
        id,
        name: input.name,
        description: input.description ?? null,
        engine: input.engine,
        settings,
        secrets: sealSecrets(services, id, {}, secrets),
        timeZone: input.timeZone ?? null,
        syncIntervalMinutes:
          input.syncIntervalMinutes ?? engine?.synced?.limits.defaultIntervalMinutes ?? 60,
        copyLimitGb: input.copyLimitGb ?? null,
        // Profiling reads every table; where the engine bills by data read, it is asked for.
        profiling: input.profiling ?? !driver.capabilities.billsByRead,
        schemas: input.schemas ?? null,
        statementLimit: input.statementLimit ?? null,
        // Null is Off, which was chosen; the default is for whoever did not say.
        cacheTtlSeconds:
          input.cacheTtlSeconds === undefined ? DEFAULT_CACHE_TTL_SECONDS : input.cacheTtlSeconds,
        createdBy: actor.subject.type === "user" ? actor.subject.userId : null,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw nameTaken(input.name);
      throw error;
    }
    await writeInitialGrant(tx, id, input.access, now);
    await queueSync(services, tx, id);
    await audit(services, tx, actor, {
      action: "datasource.create",
      entityType: "datasource",
      entityId: id,
      details: { engine: input.engine, access: input.access },
    });
  });
  return describeDatasource(services, checker, id);
}

/** A data source's properties under its `revision`: everything an update changes but the connection. */
const PROPERTIES = [
  "name",
  "description",
  "syncIntervalMinutes",
  "copyLimitGb",
  "profiling",
  "schemas",
  "statementLimit",
  "cacheTtlSeconds",
] as const;

/**
 * Changes a data source: only the fields given, written in one transaction
 * that holds the source's row, so a concurrent change is neither lost nor
 * written back. Secrets are merged with those stored under that lock. A
 * change to the connection (its settings, or a different time zone) must
 * say which revision of it it was based on (`settingsVersion`), and a
 * change to any other property the source's `revision`; each is refused
 * over a newer one.
 */
export async function updateDatasource(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  changes: {
    name?: string;
    description?: string | null;
    settings?: FormValue;
    timeZone?: string | null;
    settingsVersion?: number;
    revision?: number;
    syncIntervalMinutes?: number;
    copyLimitGb?: number | null;
    profiling?: boolean;
    schemas?: string[] | null;
    statementLimit?: number | null;
    cacheTtlSeconds?: number | null;
  },
): Promise<DatasourceDetail> {
  const { settingsVersion: basedOn, revision: readAt, ...fields } = changes;
  // What is written as it was sent; a value left out leaves its column as it is.
  const { settings: _settings, schemas: _schemas, ...columns } = fields;
  const changesProperties = PROPERTIES.some((key) => fields[key] !== undefined);
  let lifetimeChanged = false;
  const update = async (tx: Executor) => {
    // The source first (`holdSource`'s order); no key of it changes, so runs recording
    // executions on it do not wait. A change that sets the cache lifetime holds it `for
    // update`, which a write of a result holds `for key share` (`pipeline/store.ts`): the
    // write ends before the change removes the results kept under the old lifetime, or reads
    // the new one, and nothing is kept under a lifetime that has ended.
    const [current] = await tx
      .select()
      .from(dataSources)
      .where(eq(dataSources.id, id))
      .for(fields.cacheTtlSeconds !== undefined ? "update" : "no key update");
    if (!current) throw new NoviError("not-found", NOT_FOUND);
    const timeZoneChanged = fields.timeZone !== undefined && fields.timeZone !== current.timeZone;
    lifetimeChanged =
      fields.cacheTtlSeconds !== undefined && fields.cacheTtlSeconds !== current.cacheTtlSeconds;
    const changesConnection = fields.settings !== undefined || timeZoneChanged;
    const schemasChanged =
      fields.schemas !== undefined &&
      JSON.stringify(fields.schemas) !== JSON.stringify(current.schemas);
    checkInterval(services.engines.get(current.engine), fields.syncIntervalMinutes);
    checkCopyLimit(services.engines.get(current.engine), fields.copyLimitGb);
    if (schemasChanged) checkSchemas(requireDriver(services, current.engine), fields.schemas);
    if (changesConnection) {
      if (basedOn === undefined) {
        throw new NoviError(
          "invalid-request",
          "A change to the connection must say which revision of it it is based on (settingsVersion).",
          { details: { field: "settingsVersion" } },
        );
      }
      if (basedOn !== current.settingsVersion) {
        throw new NoviError(
          "conflict",
          "Someone changed this data source's connection while you were editing. Reload it and make your changes again.",
        );
      }
    }
    if (changesProperties) {
      if (readAt === undefined) {
        throw new NoviError(
          "invalid-request",
          "A change to a data source must say which revision of it it is based on (revision).",
          { details: { field: "revision" } },
        );
      }
      if (readAt !== current.revision) {
        throw new NoviError(
          "conflict",
          "Someone changed this data source while you were editing. Reload it and make your changes again.",
        );
      }
    }
    let connection: { settings: FormValue; secrets: Record<string, string> } | null = null;
    let secretsChanged: string[] = [];
    if (fields.settings !== undefined) {
      const driver = requireDriver(services, current.engine);
      checkFormValue(
        driver.form,
        fields.settings,
        secretStates(services, current, fields.settings),
      );
      const split = splitSecrets(driver.form, fields.settings);
      secretsChanged = Object.keys(split.secrets);
      connection = {
        settings: split.settings,
        secrets: sealSecrets(services, id, current.secrets, split.secrets),
      };
    }
    try {
      await tx
        .update(dataSources)
        .set({
          ...columns,
          ...(schemasChanged ? { schemas: fields.schemas ?? null } : {}),
          // A round reads one database through one choice of schemas: a change to either ends
          // the round under way, whose pass then records nothing more (`sync.ts`), and the
          // source waits for a sync, which the queue below or the next look for due ones starts.
          ...(changesConnection || schemasChanged
            ? {
                syncRound: sql`${dataSources.syncRound} + 1`,
                syncProgress: null,
                syncStatus: "pending" as const,
                syncStartedAt: null,
                lastSyncError: null,
              }
            : {}),
          ...(connection ?? {}),
          ...(changesConnection
            ? { settingsVersion: sql`${dataSources.settingsVersion} + 1` }
            : {}),
          ...(changesProperties ? { revision: sql`${dataSources.revision} + 1` } : {}),
          updatedAt: services.clock.now(),
        })
        .where(eq(dataSources.id, id));
    } catch (error) {
      if (isUniqueViolation(error) && fields.name !== undefined) throw nameTaken(fields.name);
      throw error;
    }
    // What samples said of the fields' values, they said of the database read before. One still
    // being read writes nothing: the round it began in has ended.
    if (changesConnection) {
      const own = tx.select({ id: tables.id }).from(tables).where(eq(tables.datasourceId, id));
      await tx
        .update(fieldRows)
        .set({ fingerprint: null })
        .where(and(isNotNull(fieldRows.fingerprint), inArray(fieldRows.tableId, own)));
    }
    if (changesConnection || schemasChanged) await queueSync(services, tx, id, { sooner: true });
    // Results kept under the old lifetime would be served by it: they go with it.
    if (lifetimeChanged) await tx.delete(storedResults).where(eq(storedResults.datasourceId, id));
    await audit(services, tx, actor, {
      action: "datasource.update",
      entityType: "datasource",
      entityId: id,
      details: { changed: Object.keys(fields), secretsChanged },
    });
    const saved =
      fields.statementLimit === undefined
        ? null
        : {
            limit:
              fields.statementLimit ??
              services.engines.get(current.engine)?.driver.defaultStatementLimit ??
              DEFAULT_STATEMENT_LIMIT,
            revision: current.revision + 1,
          };
    return { connectionChanged: changesConnection, saved };
  };
  const { connectionChanged } =
    fields.statementLimit === undefined
      ? await transaction(services.db, update)
      : await services.pipeline.limitChanges.save(services.db, id, update);
  if (connectionChanged) await services.connections.invalidate(id);
  // This server's copies go too; other servers' are served only while the shared entry is there.
  if (lifetimeChanged) await services.pipeline.cache.forget(id);
  return describeDatasource(services, checker, id);
}

export async function deleteDatasource(
  services: Services,
  actor: Actor,
  id: string,
): Promise<void> {
  const current = await loadSource(services, id);
  if (services.syncedKinds.get(current.engine)?.managedFiles)
    throw new NoviError("conflict", "Remove uploaded tables individually from Browse data.");
  await transaction(services.db, async (tx) => {
    await tx.delete(dataSources).where(eq(dataSources.id, id));
    await audit(services, tx, actor, {
      action: "datasource.delete",
      entityType: "datasource",
      entityId: id,
      details: { name: current.name, engine: current.engine },
    });
  });
  services.pipeline.gate.forget(id);
  await services.connections.forget(id);
  // Its kept results went with it in the database; this server's copies go too.
  await services.pipeline.cache.forget(id, true);
}

/** How long a connection test may take, and what is done with the connection afterwards. */
export interface TestOptions {
  /** The time limit, in milliseconds; 30 seconds when absent. */
  timeoutMs?: number;
}

/**
 * Runs a connection test, connecting included, within a time limit from
 * the start: a database that never answers, at connecting or at testing,
 * is reported as unreachable when the limit passes. What the driver threw
 * holds none of its secrets by here (`connectDriver`). Surprises become an
 * actionable error; nothing is left to reject unobserved.
 */
async function runTest(
  services: Pick<Services, "logger">,
  work: Promise<{ version: string }>,
  timeoutMs: number,
): Promise<{ version: string }> {
  // Whatever wins the race below, the other's end is observed.
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new NoviError(
            "datasource-unavailable",
            `The database did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} seconds. Check the host and port, and that a firewall lets this server reach it.`,
          ),
        ),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([work, timeout]);
  } catch (error) {
    if (isNoviError(error)) throw error;
    services.logger.warn("A connection test failed unexpectedly.", { error });
    throw new NoviError(
      "datasource-unavailable",
      "The connection failed in a way the driver did not explain. The server log has details.",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Closes a connection made for a test once it has opened, without anyone waiting; failures are logged. */
function closeLater(services: Pick<Services, "logger">, connection: Promise<Connection>): void {
  connection.then(
    (open) =>
      open.close().catch((error: unknown) => {
        services.logger.warn("Closing a tested connection failed.", { error });
      }),
    () => {},
  );
}

/** The draft with the saved secrets it left alone, for tests and lists alike. */
export async function connectionForm(
  services: Services,
  input: { engine: string; settings: FormValue; datasourceId?: string; settingsVersion?: number },
) {
  const driver = requireDriver(services, input.engine);
  const config: FormValue = { ...input.settings };
  let timeZone: string | null = null;
  let stored: SecretStates = {};
  if (input.datasourceId !== undefined) {
    const source = await loadSource(services, input.datasourceId);
    if (source.engine !== input.engine) {
      throw new NoviError("invalid-request", "That data source uses another engine.");
    }
    if (input.settingsVersion !== undefined && source.settingsVersion !== input.settingsVersion) {
      throw new NoviError("conflict", "The connection changed. Open the data source again.");
    }
    timeZone = source.timeZone;
    stored = secretStates(services, source, config);
    refuseLostSecrets(driver.form, config, stored);
    for (const key of secretControlKeys(driver.form)) {
      const sealed = source.secrets[key];
      if (config[key] === undefined && sealed !== undefined && !stored[key]?.lost) {
        config[key] = services.secrets.open(sealed, datasourceSecret(source.id, key));
      }
    }
  }
  return { driver, config, timeZone, stored };
}

/**
 * Tries settings that are not saved yet. With `datasourceId`, secrets left
 * out of `settings` come from that saved source, so editing a form does not
 * mean typing its password again.
 */
export async function testSettings(
  services: Services,
  input: { engine: string; settings: FormValue; datasourceId?: string },
  options: TestOptions = {},
): Promise<{ version: string }> {
  const { driver, config, timeZone, stored } = await connectionForm(services, input);
  checkFormValue(driver.form, input.settings, stored);
  const connection = services.connections.open(input.engine, config, timeZone);
  try {
    return await runTest(
      services,
      connection.then((open) => open.test()),
      options.timeoutMs ?? TEST_TIMEOUT_MS,
    );
  } finally {
    closeLater(services, connection);
  }
}

/** Tries a saved source's connection, on its pool. */
export async function testSaved(services: Services, id: string): Promise<{ version: string }> {
  await loadSource(services, id);
  const lease = services.connections.lease(id);
  try {
    return await runTest(
      services,
      lease.then((pool) => pool.connection.test()),
      TEST_TIMEOUT_MS,
    );
  } finally {
    lease.then(
      (pool) => pool.release(),
      () => {},
    );
  }
}

/**
 * Stops the sync under way of a source Novi copies: within a batch, keeping
 * what it wrote, so the next sync goes on from there. Nothing to stop is
 * not an error.
 */
export async function stopSync(services: Services, actor: Actor, id: string): Promise<void> {
  await stopCopySync(services, id, syncKey(id));
  await audit(services, services.db, actor, {
    action: "datasource.sync.stop",
    entityType: "datasource",
    entityId: id,
  });
}

/**
 * Starts a source's copy over (`startCopyOver`), whatever state it is in,
 * and queues the sync that makes it again: at once, or as soon as the sync
 * under way, which no longer holds the copy, has stopped.
 */
export async function startOver(services: Services, actor: Actor, id: string): Promise<void> {
  await startCopyOver(services, id, syncKey(id));
  await queueSync(services, services.db, id, { sooner: true });
  await audit(services, services.db, actor, {
    action: "datasource.copy.start-over",
    entityType: "datasource",
    entityId: id,
  });
}

/**
 * Queues a sync now, and answers with that job, or with the sync already
 * waiting, which is brought forward to now, or running (at most one is).
 */
export async function requestSync(
  services: Services,
  actor: Actor,
  id: string,
): Promise<SyncRequest> {
  const { engine } = await loadSource(services, id);
  return transaction(services.db, async (tx) => {
    if (services.syncedKinds.get(engine)?.managedFiles) await readFilesAgain(tx, id);
    // A source whose passes stopped their servers is read again when an administrator asks.
    await syncAgain(tx, id);
    // The job already waiting can finish between the enqueue and the look: then enqueue again.
    for (let tries = 0; tries < 3; tries++) {
      const queued = await queueSync(services, tx, id, { sooner: true });
      const job =
        queued !== null
          ? { jobId: queued, status: "queued" as const }
          : await services.jobs
              .pending(tx, syncKey(id))
              .then((found) => (found === null ? null : { jobId: found.id, status: found.status }));
      if (job === null) continue;
      await audit(services, tx, actor, {
        action: "datasource.sync",
        entityType: "datasource",
        entityId: id,
        details: { jobId: job.jobId },
      });
      return job;
    }
    throw new NoviError("unavailable", "Novi could not queue the sync. Try again in a moment.");
  });
}
