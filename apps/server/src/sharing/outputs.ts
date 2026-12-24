import { EngineFailure } from "@novi/connectors";
import {
  isNoviError,
  type NativeQuery,
  NoviError,
  type Parameter,
  type ParameterValues,
  type Publication,
  type PublicPreview,
  type QueryColumn,
} from "@novi/core";
import { hasValue, sameExpr } from "@novi/query";
import { accessFor } from "../access/checker.ts";
import type { StoredColumns } from "../db/result-columns.ts";
import type { UserSubject } from "../identity/subject.ts";
import { runQuery } from "../pipeline/run.ts";
import { scopeFor } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";

/** One reading of each SQL question, private to a single management request. */
export type NativeOutputs = Map<string, { query: NativeQuery; columns: QueryColumn[] }>;

class Observe extends Error {
  queries = new Map<string, { query: NativeQuery; name: string; keys: StoredColumns }>();
}

/** Only questions included in the authorized candidate can ask for a reading. */
export function requestOutputs(
  questions: Map<string, Publication["questions"][number]>,
  inputs: Map<string, Parameter[]>,
  values: PublicPreview["reviewValues"],
  reviewKeys: ReadonlyMap<string, StoredColumns>,
  observed?: NativeOutputs,
) {
  const needed = new Observe();
  const reviewInputs = [];
  for (const [
    id,
    {
      snapshot: { query, name, resultColumns },
    },
  ] of questions) {
    const parameters = inputs.get(id) ?? [];
    if (parameters.length) reviewInputs.push({ id, name, parameters });
    if (query.type === "native" && !sameExpr(observed?.get(id)?.query, query))
      needed.queries.set(id, { query, name, keys: reviewKeys.get(id) ?? resultColumns });
  }
  if (
    reviewInputs.some(({ id, parameters }) =>
      parameters.some((p) => !hasValue(values?.[id]?.[p.id])),
    )
  )
    throw new NoviError("invalid-request", "Choose values to review the SQL.", {
      details: { reviewInputs },
    });
  for (const [id, supplied] of Object.entries(values ?? {})) {
    const parameters = inputs.get(id);
    if (!parameters || Object.keys(supplied).some((key) => !parameters.some((p) => p.id === key)))
      throw new NoviError("conflict", "The variables changed. Review the page again.");
  }
  if (!needed.queries.size) return;
  if (observed) throw new NoviError("conflict", "The SQL changed. Review the page again.");
  throw needed;
}

type Observation =
  | { kind: "observed"; columns: QueryColumn[] }
  | { kind: "interrupted"; error: unknown }
  | { kind: "failed"; reason: string };

// Never run a data source statement inside a transaction on the application
// database. A single-row run still uses the ordinary time, memory and turn
// limits. No result is written back to the saved question.
async function observe(
  services: Services,
  subject: UserSubject,
  query: NativeQuery,
  reviewKeys: { id: string; columns: StoredColumns },
  signal: AbortSignal,
  values: ParameterValues,
): Promise<Observation> {
  const checker = accessFor(services, subject);
  const scope = scopeFor(services, checker);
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
        reviewKeys,
        fresh: true,
      },
    );
    const columns = result.columns.map(
      ({ encoding: _e, lossy: _l, nonFinite: _n, ...column }) => column,
    );
    if (!columns.length) return { kind: "failed", reason: "The SQL returned no columns." };
    return { kind: "observed", columns };
  } catch (error) {
    if (signal.aborted || error instanceof EngineFailure) return { kind: "interrupted", error };
    if (
      isNoviError(error) &&
      ["invalid-query", "query-failed", "invalid-request"].includes(error.code)
    )
      return {
        kind: "failed",
        reason:
          error.code === "invalid-request"
            ? "Check the variable values or give them defaults."
            : "Check the SQL and its variable values.",
      };
    return { kind: "interrupted", error };
  }
}

/** A builder needs only the first snapshot. SQL is measured between
 * snapshots, then the whole publication is authorized again. */
export async function withOutputs<T>(
  services: Services,
  subject: UserSubject,
  signal: AbortSignal,
  values: PublicPreview["reviewValues"],
  read: (observed?: NativeOutputs) => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Observe)) throw error;
    const observed: NativeOutputs = new Map();
    for (const [id, { query, name, keys }] of error.queries) {
      signal.throwIfAborted();
      const result = await observe(
        services,
        subject,
        query,
        { id, columns: keys },
        signal,
        values?.[id] ?? {},
      );
      if (result.kind === "interrupted") throw result.error;
      if (result.kind === "failed")
        throw new NoviError(
          "invalid-query",
          `Novi could not review “${name}”. ${result.reason} Run the question before publishing.`,
        );
      observed.set(id, { query, columns: result.columns });
    }
    signal.throwIfAborted();
    return read(observed);
  }
}
