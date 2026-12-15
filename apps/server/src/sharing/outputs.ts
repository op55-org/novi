import { EngineInterrupted } from "@novi/connectors";
import {
  isNoviError,
  type NativeQuery,
  NoviError,
  neededTags,
  type ParameterValues,
  type Publication,
  type QueryColumn,
} from "@novi/core";
import { sameExpr, templateTags } from "@novi/query";
import { eq } from "drizzle-orm";
import { accessFor } from "../access/checker.ts";
import { dataSources } from "../db/schema.ts";
import { queryLanguage } from "../engines.ts";
import type { UserSubject } from "../identity/subject.ts";
import { runQuery } from "../pipeline/run.ts";
import { scopeFor } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";

/** One reading of each SQL question, private to a single management request. */
export type NativeOutputs = Map<string, { query: NativeQuery; columns: QueryColumn[] }>;

class Observe extends Error {
  queries = new Map<string, NativeQuery>();
}

/** Only questions included in the authorized candidate can ask for a reading. */
export function requestOutputs(
  questions: Map<string, Publication["questions"][number]>,
  observed?: NativeOutputs,
) {
  const needed = new Observe();
  for (const [
    id,
    {
      snapshot: { query },
    },
  ] of questions) {
    if (query.type === "native" && !sameExpr(observed?.get(id)?.query, query))
      needed.queries.set(id, query);
  }
  if (!needed.queries.size) return;
  if (observed) throw new NoviError("conflict", "The SQL changed. Review the page again.");
  throw needed;
}

// Never run a data source statement inside a transaction on the application
// database. A single-row run still uses the ordinary time, memory and turn
// limits. No result is written back to the saved question.
async function observe(
  services: Services,
  subject: UserSubject,
  query: NativeQuery,
  signal: AbortSignal,
): Promise<QueryColumn[]> {
  const checker = accessFor(services, subject);
  const scope = scopeFor(services, checker);
  const values: ParameterValues = {};
  if (query.tags.length) {
    const [source] = await services.db
      .select({ engine: dataSources.engine })
      .from(dataSources)
      .where(eq(dataSources.id, query.datasourceId));
    const engine = source && services.engines.get(source.engine);
    const language = engine && queryLanguage(engine, query.language);
    if (!language) throw new NoviError("unsupported", "This question's language isn't available.");
    const needed = neededTags(query.tags, templateTags(query.text, language.syntax).uses);
    for (const tag of query.tags) {
      if (tag.default != null || (!tag.required && !needed.has(tag.name))) continue;
      // Supply only required values. Any other selection must still yield
      // the exact approved names to reach a visitor.
      const day = "2000-01-01";
      values[tag.name] =
        tag.type === "date-range"
          ? { type: "absolute", from: day, to: day }
          : tag.type === "date"
            ? day
            : tag.type === "boolean"
              ? false
              : tag.type === "number"
                ? "1"
                : "example";
    }
  }
  try {
    const result = await runQuery(
      {
        services,
        subject,
        scope,
        now: services.clock.now().getTime(),
        signal,
      },
      {
        kind: "ad-hoc",
        origin: "composed",
        source: { type: "query", query },
        values,
        rowLimit: 1,
        fresh: true,
      },
    );
    return result.columns.map(({ encoding: _e, lossy: _l, nonFinite: _n, ...column }) => column);
  } catch (error) {
    if (error instanceof EngineInterrupted) throw error;
    if (
      isNoviError(error) &&
      ["invalid-query", "query-failed", "invalid-request"].includes(error.code)
    )
      return [];
    throw error;
  }
}

/** A builder needs only the first snapshot. SQL is measured between
 * snapshots, then the whole publication is authorized again. */
export async function withOutputs<T>(
  services: Services,
  subject: UserSubject,
  signal: AbortSignal,
  read: (observed?: NativeOutputs) => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Observe)) throw error;
    const observed: NativeOutputs = new Map();
    for (const [id, query] of error.queries)
      observed.set(id, { query, columns: await observe(services, subject, query, signal) });
    return read(observed);
  }
}
