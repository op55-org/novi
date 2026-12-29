import {
  type BaseType,
  baseTypeSchema,
  call,
  col,
  type FilterValue,
  type Fingerprint,
  isNoviError,
  isStorable,
  type NamedExpr,
  type ResultSet,
  type StructuredQuery,
  typeFamily,
  valueAt,
} from "@novi/core";
import { and, asc, eq, type SQL, sql } from "drizzle-orm";
import { accessFor } from "../access/checker.ts";
import { holdRound } from "../datasources/metadata.ts";
import type { Executor } from "../db/database.ts";
import { dataSources, fields, jobs, tables } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { systemSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { type RunEnvironment, runQuery } from "./run.ts";
import { scopeFor } from "./scope.ts";
import { compareValues, distinctValuesQuery, valuesOf } from "./values.ts";

/**
 * Profiling: after a sync, each field's fingerprint (distinct count, share
 * missing, smallest and largest) from a sample of its table, which filter
 * widgets, binning, and semantic types use for defaults.
 *
 * - Every sample is a query through the pipeline as the system subject, so
 *   it has the same limits, recording, and cancellation as any run, and its
 *   own place at the data source, apart from people's (the run gate's
 *   background class).
 * - A sample reads at most `SAMPLE_ROWS` rows (the first the data source
 *   gives, unordered). The fingerprint says how many it read and whether
 *   that was the whole table (`complete`); only then do its counts and
 *   range describe the table, and only then, for a field of few distinct
 *   values (`LISTED_VALUES` at most), does it keep them all (`values`).
 * - **What it read is written only in the sync round it read it in**
 *   (`dataSources.syncRound`): a sync in between may have found the table
 *   otherwise, twice even and the same again, so its samples say nothing
 *   sure of it now. The next pass takes that table first.
 * - Extremes are exact or left out: a number a double cannot hold is not
 *   rounded into one. A fingerprint is stamped with when its sample was
 *   computed, which for a cached sample is when it was cached.
 * - A data source may turn profiling off (`data_sources.profiling`).
 * - Each pass profiles at most `TABLES_PER_PASS` tables within
 *   `PASS_BUDGET_MS`, the least recently profiled first, so a source with
 *   thousands of tables is profiled over several passes (one after each
 *   sync), each continuing where the last stopped. A table that fails or
 *   runs out of time is skipped; the others go on.
 */

const SAMPLE_ROWS = 10_000;
/** The most distinct values a fingerprint keeps as a complete list. */
const LISTED_VALUES = 200;
const COLUMNS_PER_QUERY = 20;
const MAX_COLUMNS = 200;
const QUERY_TIMEOUT_MS = 30_000;
/** Tables one pass profiles at most. */
const TABLES_PER_PASS = 200;
/** How long one pass may take, in milliseconds. */
export const PASS_BUDGET_MS = 10 * 60_000;

/** The job kind. */
export const PROFILE_JOB = "profile";

/**
 * Queues profiling of a source, unless it is already waiting. One asked for
 * while a pass runs follows it: a pass frees its key as it begins, for it
 * may have read tables as they were before the sync that asks.
 */
export async function queueProfile(
  services: Pick<Services, "jobs">,
  executor: Executor,
  datasourceId: string,
): Promise<void> {
  await services.jobs.enqueue(executor, {
    kind: PROFILE_JOB,
    payload: { datasourceId },
    dedupeKey: `${PROFILE_JOB}:${datasourceId}`,
    maxAttempts: 1,
  });
}

/** The jobs a server may take: of a source whose pass is running, on any server, the next one waits. */
export const profilesApart = (): SQL => sql`not exists (
  select 1 from ${jobs} as running
  where running.kind = ${PROFILE_JOB} and running.status = 'running'
    and running.payload ->> 'datasourceId' = ${jobs.payload} ->> 'datasourceId'
)`;

/** Types whose values are counted; minimums and maximums are kept for numbers and times. */
function profiled(type: BaseType): "range" | "count" | null {
  const family = typeFamily(type);
  if (family === "number" || family === "temporal") return "range";
  if (family === "string" || family === "boolean") return "count";
  return null;
}

/** How much one pass may do; the defaults unless a test sets less. */
export interface PassLimits {
  tables: number;
  budgetMs: number;
}

/**
 * One pass of profiling over a source's active tables, the least recently
 * profiled first. A source that cannot run queries at all ends the pass.
 */
export async function profileDatasource(
  services: Services,
  datasourceId: string,
  limits: PassLimits = { tables: TABLES_PER_PASS, budgetMs: PASS_BUDGET_MS },
  signal?: AbortSignal,
): Promise<void> {
  const [source] = await services.db
    .select({ profiling: dataSources.profiling })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) return;
  if (!source.profiling) {
    services.logger.info("Profiling is off for this data source; skipped.", { datasourceId });
    return;
  }
  const subject = systemSubject("profile");
  const scope = scopeFor(services, accessFor(services, subject));
  const until = Date.now() + limits.budgetMs;
  const tableRows = await services.db
    .select({ id: tables.id, schema: tables.schema, name: tables.name })
    .from(tables)
    .where(and(eq(tables.datasourceId, datasourceId), eq(tables.active, true)))
    .orderBy(sql`${tables.profiledAt} asc nulls first`, asc(tables.schema), asc(tables.name))
    .limit(limits.tables);
  let profiledFields = 0;
  let profiledTables = 0;
  for (const table of tableRows) {
    if (signal?.aborted) {
      services.logger.info("Profiling was stopped; the next pass continues.", {
        datasourceId,
        tables: profiledTables,
      });
      break;
    }
    if (Date.now() >= until) {
      services.logger.info("Profiling used its time for this pass; the next continues.", {
        datasourceId,
        tables: profiledTables,
      });
      break;
    }
    const environment: RunEnvironment = {
      services,
      subject,
      scope,
      signal: AbortSignal.any([
        AbortSignal.timeout(Math.max(1, until - Date.now())),
        ...(signal ? [signal] : []),
      ]),
      now: services.clock.now().getTime(),
    };
    try {
      const profiled = await profileTable(services, environment, datasourceId, table);
      if (profiled === null) continue;
      profiledFields += profiled;
    } catch (error) {
      if (isNoviError(error) && ["datasource-unavailable", "unsupported"].includes(error.code)) {
        services.logger.info("Profiling stopped: the data source cannot run queries now.", {
          datasourceId,
          code: error.code,
        });
        return;
      }
      services.logger.warn("Profiling a table failed; it was skipped.", {
        datasourceId,
        tableId: table.id,
        code: isNoviError(error) ? error.code : "internal",
      });
    }
    // Tried, whether or not it worked: the next pass starts with the others.
    await services.db
      .update(tables)
      .set({ profiledAt: services.clock.now() })
      .where(eq(tables.id, table.id));
    profiledTables++;
  }
  services.logger.info("Profiled a data source.", {
    datasourceId,
    tables: profiledTables,
    fields: profiledFields,
  });
}

/**
 * Profiles the fields of one table; returns how many, or null where a sync
 * began or ended meanwhile, and what was read after that is left out.
 */
async function profileTable(
  services: Services,
  env: RunEnvironment,
  datasourceId: string,
  table: { id: string; schema: string | null; name: string },
): Promise<number | null> {
  // Before the fields, so they are of this round or of one that ends it.
  const [source] = await services.db
    .select({ round: dataSources.syncRound })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) return null;
  const fieldRows = await services.db
    .select({ id: fields.id, name: fields.name, baseType: fields.baseType })
    .from(fields)
    .where(and(eq(fields.tableId, table.id), eq(fields.active, true)))
    .orderBy(asc(fields.position));
  const chosen = fieldRows
    .flatMap((field) => {
      const type = baseTypeSchema.safeParse(field.baseType);
      const kind = type.success ? profiled(type.data) : null;
      return kind === null ? [] : [{ ...field, kind }];
    })
    .slice(0, MAX_COLUMNS);
  let count = 0;
  for (let start = 0; start < chosen.length; start += COLUMNS_PER_QUERY) {
    const chunk = chosen.slice(start, start + COLUMNS_PER_QUERY);
    const fingerprints = await sample(env, datasourceId, table, chunk);
    const written = await transaction(services.db, async (tx) => {
      if (!(await holdRound(tx, datasourceId, source.round))) return false;
      for (const { id, baseType } of chunk) {
        const fingerprint = fingerprints.get(id);
        if (!fingerprint) continue;
        // The round itself, still reading, may have given the field another type and dropped
        // what was known of its values: a sample of the type before does not bring it back.
        await tx
          .update(fields)
          .set({ fingerprint })
          .where(and(eq(fields.id, id), eq(fields.baseType, baseType)));
      }
      return true;
    });
    if (!written) return null;
    count += fingerprints.size;
  }
  return count;
}

/** Fingerprints of some fields of one table, from one sample query. */
async function sample(
  env: RunEnvironment,
  datasourceId: string,
  table: { schema: string | null; name: string },
  chunk: { id: string; name: string; kind: "range" | "count" }[],
): Promise<Map<string, Fingerprint>> {
  const aggregations: NamedExpr[] = [{ name: "rows", expr: call("count", []) }];
  chunk.forEach((field, index) => {
    const column = col(field.name);
    aggregations.push(
      { name: `present_${index}`, expr: call("count", [column]) },
      { name: `distinct_${index}`, expr: call("count-distinct", [column]) },
    );
    if (field.kind === "range") {
      aggregations.push(
        { name: `min_${index}`, expr: call("min", [column]) },
        { name: `max_${index}`, expr: call("max", [column]) },
      );
    }
  });
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: table.schema, table: table.name },
    stages: [
      { fields: chunk.map((field) => col(field.name)), limit: SAMPLE_ROWS },
      { aggregations },
    ],
  };
  const result = await runQuery(env, {
    kind: "profile",
    origin: "composed",
    source: { type: "query", query },
    timeoutMs: QUERY_TIMEOUT_MS,
    // It stands until the next sync: an answer kept from the one before would outlive its lifetime.
    fresh: true,
  });
  const rows = exact(result, "rows") ?? 0;
  const complete = rows < SAMPLE_ROWS;
  const sampledAt = result.computedAt;
  const out = new Map<string, Fingerprint>();
  for (const [index, field] of chunk.entries()) {
    const present = exact(result, `present_${index}`);
    const distinctCount = exact(result, `distinct_${index}`);
    const fingerprint: Fingerprint = {
      distinctCount,
      nullShare: rows > 0 && present !== null ? Math.min(1, Math.max(0, 1 - present / rows)) : null,
      min: field.kind === "range" ? exact(result, `min_${index}`) : null,
      max: field.kind === "range" ? exact(result, `max_${index}`) : null,
      sampledAt,
      sampleRows: rows,
      complete,
    };
    if (
      field.kind === "count" &&
      complete &&
      distinctCount !== null &&
      distinctCount <= LISTED_VALUES
    ) {
      const values = await listValues(env, datasourceId, table, field.name);
      if (values !== null) fingerprint.values = values;
    }
    out.set(field.id, fingerprint);
  }
  return out;
}

/**
 * A number of the result's one row, when it is held exactly: a column a
 * double could not hold exactly (`lossy`, or sent as digits) gives null.
 */
function exact(result: ResultSet, name: string): number | null {
  const index = result.columns.findIndex((column) => column.name === name);
  const column = result.columns[index];
  const data = result.data[index];
  if (column === undefined || data === undefined || result.rowCount === 0) return null;
  if (column.lossy || column.encoding === "string") return null;
  const found = valueAt(data, 0);
  return typeof found === "number" && Number.isFinite(found) ? found : null;
}

/**
 * Every distinct value of a field of a table read whole, sorted; null if
 * there are more than kept, or if one is text Novi's database cannot hold
 * (many engines' text may hold U+0000), which would make the list not whole.
 */
async function listValues(
  env: RunEnvironment,
  datasourceId: string,
  table: { schema: string | null; name: string },
  name: string,
): Promise<FilterValue["value"][] | null> {
  // One more than kept, and no sort: some values, so a list cut short is known to be.
  const values = distinctValuesQuery(datasourceId, table, col(name), null);
  const [stage] = values.stages;
  const query: StructuredQuery = {
    ...values,
    stages: stage === undefined ? [] : [{ ...stage, limit: LISTED_VALUES + 1 }],
  };
  const result = await runQuery(env, {
    kind: "profile",
    origin: "composed",
    source: { type: "query", query },
    choices: true,
    rowLimit: LISTED_VALUES,
    timeoutMs: QUERY_TIMEOUT_MS,
    fresh: true,
  });
  if (result.truncated) return null;
  const listed = valuesOf(result).map((value) => value.value);
  if (listed.some((value) => typeof value === "string" && !isStorable(value))) return null;
  return listed.sort(compareValues);
}
