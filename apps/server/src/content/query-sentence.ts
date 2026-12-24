import type { InstanceSettings, Query } from "@novi/core";
import { type ResolvedQuery, resolvedSentence, tagWords } from "@novi/query";
import { queryLanguage } from "../engines.ts";
import { reportZone } from "../pipeline/scope.ts";
import type { SourceGraph } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";

/**
 * What a query asks, in words. Names are read from the same authorized
 * graph as the question or its published copy, and its times are said in
 * the zone its answers are in.
 */
export function querySentence(
  services: Services,
  graph: SourceGraph,
  query: Query,
  resolved: ResolvedQuery | null,
  settings: Pick<InstanceSettings, "reportTimeZone">,
) {
  const source = graph.sources.get(query.datasourceId);
  if (query.type === "structured") {
    return resolved
      ? resolvedSentence(resolved, { timeZone: reportZone(query, source, settings) })
      : null;
  }
  const engine = source && services.engines.get(source.engine);
  const language = engine && queryLanguage(engine, query.language);
  return tagWords(
    query,
    (field) => {
      const table = source?.metadata.get(field);
      if (!table || table.access.level === "none") return undefined;
      const column = table.relation.columns.find((c) => c.name === field.column);
      return column && `${table.displayName} · ${column.displayName}`;
    },
    language?.syntax,
  );
}
