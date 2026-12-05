import {
  type BaseType,
  baseTypeSchema,
  call,
  col,
  type Fingerprint,
  isNoviError,
  type NamedExpr,
  type StructuredQuery,
  typeFamily,
  valueAt,
} from "@novi/core";
import { and, asc, eq } from "drizzle-orm";
import { accessFor } from "../access/checker.ts";
import type { Executor } from "../db/database.ts";
import { fields, tables } from "../db/schema.ts";
import { systemSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { runQuery } from "./run.ts";
import { scopeFor } from "./scope.ts";

/**
 * Profiling: after a sync, each field's fingerprint (distinct count, share
 * missing, smallest and largest) from a sample of its table, which filter
 * widgets, binning, and semantic types use for defaults.
 *
 * Every sample is a query through the pipeline as the system subject, so it
 * has the same limits, recording, and cancellation as any run. Its cost per
 * table is bounded: at most `SAMPLE_ROWS` rows (the first the data source
 * gives, unordered), at most `MAX_COLUMNS` fields, `COLUMNS_PER_QUERY` per
 * query, each query within `QUERY_TIMEOUT_MS`; and at most `MAX_TABLES`
 * tables per source. Distinct counts are of the sample, so they stop at its
 * size.
 */

export const SAMPLE_ROWS = 10_000;
const COLUMNS_PER_QUERY = 20;
const MAX_COLUMNS = 200;
const MAX_TABLES = 1_000;
const QUERY_TIMEOUT_MS = 30_000;

/** The job kind. */
export const PROFILE_JOB = "profile";

/** Queues profiling of a source, unless it is already waiting or running. */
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

/** Types whose values are counted; minimums and maximums are kept for numbers and times. */
function profiled(type: BaseType): "range" | "count" | null {
  const family = typeFamily(type);
  if (family === "number" || family === "temporal") return "range";
  if (family === "string" || family === "boolean") return "count";
  return null;
}

/**
 * Profiles the active tables of a source. A table that fails is skipped and
 * logged; a source that cannot run queries at all stops the job.
 */
export async function profileDatasource(services: Services, datasourceId: string): Promise<void> {
  const subject = systemSubject("profile");
  const checker = accessFor(services, subject);
  const scope = scopeFor(services, checker);
  const tableRows = await services.db
    .select({ id: tables.id, schema: tables.schema, name: tables.name })
    .from(tables)
    .where(and(eq(tables.datasourceId, datasourceId), eq(tables.active, true)))
    .orderBy(asc(tables.schema), asc(tables.name))
    .limit(MAX_TABLES);
  let profiledFields = 0;
  for (const table of tableRows) {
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
    try {
      for (let start = 0; start < chosen.length; start += COLUMNS_PER_QUERY) {
        const chunk = chosen.slice(start, start + COLUMNS_PER_QUERY);
        const fingerprints = await sample(services, scope, datasourceId, table, chunk);
        for (const [fieldId, fingerprint] of fingerprints) {
          await services.db.update(fields).set({ fingerprint }).where(eq(fields.id, fieldId));
          profiledFields++;
        }
      }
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
  }
  services.logger.info("Profiled a data source.", { datasourceId, fields: profiledFields });
}

/** Fingerprints of some fields of one table, from one sample query. */
async function sample(
  services: Services,
  scope: ReturnType<typeof scopeFor>,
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
  const now = services.clock.now();
  const result = await runQuery(
    {
      services,
      subject: systemSubject("profile"),
      scope,
      signal: new AbortController().signal,
      now: now.getTime(),
    },
    {
      kind: "profile",
      origin: "composed",
      source: { type: "query", query },
      timeoutMs: QUERY_TIMEOUT_MS,
    },
  );
  const value = (name: string): number | null => {
    const index = result.columns.findIndex((column) => column.name === name);
    const data = index < 0 ? undefined : result.data[index];
    const found = data === undefined || result.rowCount === 0 ? null : valueAt(data, 0);
    return typeof found === "number" && Number.isFinite(found) ? found : null;
  };
  const rows = value("rows") ?? 0;
  const out = new Map<string, Fingerprint>();
  chunk.forEach((field, index) => {
    const present = value(`present_${index}`);
    out.set(field.id, {
      distinctCount: value(`distinct_${index}`),
      nullShare: rows > 0 && present !== null ? Math.min(1, Math.max(0, 1 - present / rows)) : null,
      min: field.kind === "range" ? value(`min_${index}`) : null,
      max: field.kind === "range" ? value(`max_${index}`) : null,
      sampledAt: now.toISOString(),
    });
  });
  return out;
}
