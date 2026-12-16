import { uploadedColumn } from "@novi/connectors";
import {
  type FileChoices,
  type FileReading,
  isNoviError,
  type NativeQuery,
  type ParameterTarget,
  type ParameterType,
  type Publication,
  type Query,
  type RelationInfo,
} from "@novi/core";
import { filterTargets, lex, parameterFits, withFilterTargets } from "@novi/query";
import { eq } from "drizzle-orm";
import { describeField } from "../datasources/field.ts";
import { humanize, inferSemanticType } from "../datasources/naming.ts";
import type { Executor } from "../db/database.ts";
import { fields } from "../db/schema.ts";
import { type EngineDefinition, queryLanguage } from "../engines.ts";
import { systemSubject } from "../identity/subject.ts";
import { sourceOptions } from "../pipeline/combine.ts";
import { checkConfirmedNames } from "../pipeline/confirmed.ts";
import { targetKey } from "../pipeline/parameters.ts";
import { checkOnly } from "../pipeline/run.ts";
import { QueryScope } from "../pipeline/scope.ts";
import { graphColumns, graphErrors, resolveSources } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";
import { publishedFields } from "../sharing/fields.ts";
import { PublishedScope } from "../sharing/scope.ts";
import { publishedRun } from "../sharing/visit.ts";
import { accessFor } from "./checker.ts";

/** A correction can put a different field under an existing approved name. */
export function namedColumns(choices: FileChoices, reading: FileReading) {
  return reading.columns.flatMap((c, i) => (!c.omit && choices.columns?.[i]?.name ? [c.name] : []));
}

/** How sync will describe the new copy. A field returning by name
 * recovers its administrator's edits even when it is inactive today. */
export async function uploadRelation(
  db: Executor,
  id: string,
  name: string,
  reading: FileReading,
): Promise<RelationInfo> {
  const prior = new Map(
    (await db.select().from(fields).where(eq(fields.tableId, id))).map((f) => [f.name, f]),
  );
  return {
    name,
    displayName: name,
    schema: null,
    columns: reading.columns
      .filter((c) => !c.omit)
      .map((c) => {
        const info = uploadedColumn(c);
        const saved = prior.get(c.name);
        const field = saved && describeField(saved);
        return {
          ...info,
          displayName: field?.displayName ?? humanize(c.name),
          primaryKey: false,
          temporalStorage:
            field && saved?.edited.includes("temporalStorage")
              ? field.temporalStorage
              : info.temporalStorage,
          semanticType:
            field && saved?.edited.includes("semanticType")
              ? field.semanticType
              : inferSemanticType({ ...info, primaryKey: false, foreignKey: false }),
          visibility: field?.visibility ?? "visible",
          display: field?.display ?? null,
          foreignKey: field?.foreignKey ?? null,
          fingerprint: null,
        };
      }),
  };
}

/** Match whole identifiers under the source’s quoting rules. A miss can
 * still read the table through a variable or a computed name. */
export function namesTable(engine: EngineDefinition | undefined, table: string) {
  const name = table.toLowerCase();
  return (query: NativeQuery) => {
    if (query.tags.some((tag) => tag.kind === "field-filter" && tag.field?.table === table))
      return true;
    const language = engine && queryLanguage(engine, query.language);
    if (!language) return false;
    const { text } = query;
    let start = 0,
      found = false;
    function plain(end: number) {
      const words = text.slice(start, end).replaceAll(/\{\{[^}]*\}\}/gu, " ");
      return (
        words
          .toLowerCase()
          .match(/[\p{L}\p{N}_$]+/gu)
          ?.includes(name) ?? false
      );
    }
    lex(text, language.syntax, (kind, from, to) => {
      found ||= plain(from);
      if (kind === "identifier") {
        const quote = text.charAt(from);
        found ||=
          text
            .slice(from + 1, to - 1)
            .replaceAll(quote + quote, quote)
            .toLowerCase() === name;
      }
      start = to;
    });
    return found || plain(text.length);
  };
}

type Wire = { type: ParameterType; target: ParameterTarget };
type Use = {
  direct: boolean;
  possible: boolean;
  sql: boolean;
  valid: boolean;
  outputs: ReturnType<typeof publishedFields>;
};

/** Compare two private readings of the same graph. A target can be the
 * only path from a card to this table. No data source statement runs. */
export async function uploadUses(
  services: Services,
  db: Executor,
  source: string,
  table: string,
  next: RelationInfo | null | undefined,
  names: ReturnType<typeof namesTable>,
  copy?: Extract<Publication, { version: 2 }>,
) {
  const subject = systemSubject("uploaded table dependencies");
  const checker = accessFor({ db }, subject);
  const scopeForReading = () =>
    copy ? new PublishedScope(db, checker, copy) : new QueryScope(db, checker);
  const before = scopeForReading();
  const after = next === undefined ? before : scopeForReading();
  const ref = { schema: null, table };
  await before.metadata(source).load([ref]);
  if (next !== undefined) await after.metadata(source).preview(ref, next);
  const current = before.metadata(source).get(ref)?.relation;
  const options = ({ engine }: { engine: string }) =>
    sourceOptions(services, services.engines.get(engine)?.dialect);
  const signal = new AbortController().signal;
  const now = services.clock.now().getTime();

  async function inspect(scope: QueryScope, query: Query, wire?: Wire, id?: string): Promise<Use> {
    const use: Use = { direct: false, possible: false, sql: false, valid: false, outputs: [] };
    const target = wire?.target;
    const bound =
      target && query.type === "structured" ? withFilterTargets(query, [target]) : query;
    const native = (q: NativeQuery) => {
      if (q.datasourceId !== source) return;
      if (names(q)) {
        use.direct = true;
        use.sql = true;
      } else use.possible = true;
    };
    if (query.type === "native") native(query);
    try {
      // SQL outputs can only be measured by executing the statement.
      // Builders can also fail after resolution, e.g. an empty projection.
      if (copy && id && query.type === "native") checkConfirmedNames(copy.outputs[id] ?? []);
      const graph =
        copy && id && !wire && query.type === "structured"
          ? await checkOnly(
              { services: { ...services, db }, subject, scope, signal, now },
              publishedRun(copy, id),
            )
          : await resolveSources(scope, bound, { rootScope: "all", resolve: options });
      for (const node of [graph.root, ...graph.questions.values()]) {
        if (node.reads.tables.some((r) => r.datasourceId === source && r.table === table))
          use.direct = true;
        const q = "query" in node ? node.query : node.row.query;
        if (q.type === "native") native(q);
      }
      if (graphErrors(graph)) return use;
      for (const q of [query, ...Array.from(graph.questions.values(), (node) => node.row.query)]) {
        if (q.type !== "native") continue;
        for (const tag of q.tags) {
          if (tag.kind !== "field-filter" || !tag.field) continue;
          const field = tag.field;
          const column = scope
            .metadata(q.datasourceId)
            .get(field)
            ?.relation.columns.find((c) => c.name === field.column);
          if (!column || !parameterFits(tag.type, column.baseType)) return use;
        }
      }
      if (copy && wire) use.outputs = publishedFields(graph, { target: wire.target });
      if (!wire) {
        if (copy && id) use.outputs = publishedFields(graph, { outputs: copy.outputs[id] ?? [] });
        use.valid = true;
      } else if (wire.target.type === "tag") {
        const name = wire.target.name;
        use.valid =
          query.type === "native" &&
          query.tags.some((t) => t.name === name && t.type === wire.type);
      } else if (query.type === "structured") {
        const provider = graph.metadata.provider(graphColumns(graph), "all", undefined, (id) =>
          graph.sources.get(id),
        );
        use.valid = filterTargets(query, provider, wire.type, {
          functions: services.pipeline.functions,
          keyTypes: graph.root.resolved?.keyTypes,
        }).some((c) => targetKey({ type: "column", ...c }) === targetKey(wire.target));
      }
    } catch (error) {
      if (
        !isNoviError(error) ||
        ![
          "invalid-query",
          "invalid-request",
          "forbidden",
          "conflict",
          "not-found",
          "unsupported",
        ].includes(error.code)
      )
        throw error;
    }
    return use;
  }

  // A dashboard can show one query many times. Reuse the decision only
  // inside this private graph. Every caller still records its own revision.
  async function compare(query: Query, wire?: Wire, id?: string) {
    const prior = await inspect(before, query, wire, id);
    const future = before === after ? prior : await inspect(after, query, wire, id);
    const broken = prior.valid && !future.valid;
    return { prior, future, broken };
  }
  const decisions = new Map<string, ReturnType<typeof compare>>();
  function read(query: Query, wire?: Wire, id?: string) {
    const key = JSON.stringify([query, wire, id && copy?.outputs[id]]);
    let result = decisions.get(key);
    if (!result) {
      result = compare(query, wire, id);
      decisions.set(key, result);
    }
    return result;
  }
  return { current, read };
}
