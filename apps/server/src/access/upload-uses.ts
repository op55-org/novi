import { uploadedColumn } from "@novi/connectors";
import {
  type FileReading,
  isNoviError,
  type NativeQuery,
  type ParameterTarget,
  type ParameterType,
  type Publication,
  type Query,
  type RelationInfo,
} from "@novi/core";
import { filterTargets, parameterFits, withFilterTargets } from "@novi/query";
import { eq } from "drizzle-orm";
import { describeField } from "../datasources/metadata.ts";
import { humanize, inferSemanticType } from "../datasources/naming.ts";
import type { Executor } from "../db/database.ts";
import { fields } from "../db/schema.ts";
import { systemSubject } from "../identity/subject.ts";
import { sourceOptions } from "../pipeline/combine.ts";
import { targetKey } from "../pipeline/parameters.ts";
import { QueryScope } from "../pipeline/scope.ts";
import { graphColumns, graphErrors, resolveSources } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";
import { PublishedScope } from "../sharing/scope.ts";
import { accessFor } from "./checker.ts";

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

/** SQL can construct identifiers dynamically. These are positive hints
 * only. An absence of hints never establishes independence. */
export function mentionsTable(query: NativeQuery, table: string) {
  if (query.tags.some((tag) => tag.kind === "field-filter" && tag.field?.table === table))
    return true;
  const text = query.text;
  const written = text.toLowerCase();
  const name = table.toLowerCase();
  return written.includes(name) || written.includes(name.replaceAll('"', '""'));
}

/** Resolve the whole graph twice without changing the metadata of any run.
 * A wire can reach a table the question alone never reads, so resolve it
 * as a filter too. A click on the card uses this same wiring. A SQL
 * question that spells the table's name stands as broken by any change to
 * the table's columns: what its text needs of them is not known. */
export async function uploadUses(
  services: Services,
  db: Executor,
  source: string,
  table: string,
  next: RelationInfo | null,
  copy?: Publication,
) {
  const checker = accessFor({ db }, systemSubject("uploaded table dependencies"));
  const scopeForReading = () =>
    copy ? new PublishedScope(db, checker, copy) : new QueryScope(db, checker);
  const before = scopeForReading();
  const after = scopeForReading();
  const ref = { schema: null, table };
  await before.metadata(source).load([ref]);
  await after.metadata(source).preview(ref, next);
  const current = before.metadata(source).get(ref)?.relation;
  const proposed = after.metadata(source).get(ref)?.relation;
  // Added fields alone stay outside a publication's projection.
  const checkSql =
    !copy ||
    !proposed ||
    current?.columns.some(
      (column) =>
        !proposed.columns.some(
          (other) => other.name === column.name && other.baseType === column.baseType,
        ),
    );
  const options = ({ engine }: { engine: string }) =>
    sourceOptions(services, services.engines.get(engine)?.dialect);

  async function resolves(
    scope: QueryScope,
    query: Query,
    wire?: { type: ParameterType; target: ParameterTarget },
  ) {
    const changed = scope === after;
    const target = wire?.target;
    const bound =
      target && query.type === "structured" ? withFilterTargets(query, [target]) : query;
    try {
      const graph = await resolveSources(scope, bound, { rootScope: "all", resolve: options });
      if (graphErrors(graph)) return false;
      // The declared fields of SQL variables are its resolvable references.
      // Never run a person's SQL to discover other dependencies.
      for (const q of [query, ...Array.from(graph.questions.values(), (node) => node.row.query)]) {
        if (q.type !== "native") continue;
        if (changed && checkSql && !wire && q.datasourceId === source && mentionsTable(q, table))
          return false;
        for (const tag of q.tags) {
          if (tag.kind !== "field-filter" || !tag.field) continue;
          const field = tag.field;
          const column = scope
            .metadata(q.datasourceId)
            .get(field)
            ?.relation.columns.find((c) => c.name === field.column);
          if (!column || !parameterFits(tag.type, column.baseType)) return false;
        }
      }
      if (!wire) return true;
      if (wire.target.type === "tag") {
        const name = wire.target.name;
        return (
          query.type === "native" && query.tags.some((t) => t.name === name && t.type === wire.type)
        );
      }
      if (query.type !== "structured") return false;
      const provider = graph.metadata.provider(graphColumns(graph), "all", undefined, (id) =>
        graph.sources.get(id),
      );
      return filterTargets(query, provider, wire.type, {
        functions: services.pipeline.functions,
      }).some((c) => targetKey({ type: "column", ...c }) === targetKey(wire.target));
    } catch (error) {
      if (
        isNoviError(error) &&
        ["invalid-query", "forbidden", "conflict", "not-found"].includes(error.code)
      )
        return false;
      throw error;
    }
  }
  return {
    current,
    async breaks(query: Query, wire?: { type: ParameterType; target: ParameterTarget }) {
      return (await resolves(before, query, wire)) && !(await resolves(after, query, wire));
    },
  };
}
