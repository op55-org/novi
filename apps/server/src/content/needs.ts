import type { NativeQuery, NeededVariable, Query } from "@novi/core";
import { neededVariables } from "@novi/query";
import { inIds } from "../db/arrays.ts";
import { dataSources } from "../db/schema.ts";
import { queryLanguage } from "../engines.ts";
import type { Services } from "../services.ts";

/**
 * What each of `queries` cannot run without, by its text and its tags, for
 * whoever may see the query. The engines whose languages read the texts are
 * looked up once for all, and only where a query has a variable. In the
 * shape a question's and a card's answer hold it: nothing where nothing is
 * needed.
 */
export async function needsOf(
  { db, engines }: Pick<Services, "db" | "engines">,
  queries: Iterable<Query>,
): Promise<(query: Query) => { needs?: NeededVariable[] }> {
  const written = [...queries].filter(
    (query): query is NativeQuery => query.type === "native" && query.tags.length > 0,
  );
  const ids = [...new Set(written.map((query) => query.datasourceId))];
  const rows =
    ids.length === 0
      ? []
      : await db
          .select({ id: dataSources.id, engine: dataSources.engine })
          .from(dataSources)
          .where(inIds(dataSources.id, ids));
  const engineOf = new Map(rows.map(({ id, engine }) => [id, engines.get(engine)]));
  return (query) => {
    if (query.type !== "native" || query.tags.length === 0) return {};
    const engine = engineOf.get(query.datasourceId);
    const needs = neededVariables(query, engine && queryLanguage(engine, query.language)?.syntax);
    return needs.length === 0 ? {} : { needs };
  };
}
