import type { Query } from "@novi/core";
import { type ResolvedQuery, resolvedSentence, tagWords } from "@novi/query";
import { queryLanguage } from "../engines.ts";
import type { SourceGraph } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";

/** Read names from the same authorized graph as the question or its published copy. */
export function querySentence(
  services: Services,
  graph: SourceGraph,
  query: Query,
  resolved: ResolvedQuery | null,
) {
  if (query.type === "structured") return resolved ? resolvedSentence(resolved) : null;
  const source = graph.sources.get(query.datasourceId);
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
