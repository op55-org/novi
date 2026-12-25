import { findContentInput, findContentOutput } from "@novi/core";
import { search } from "../../content/search.ts";
import { defineTool } from "../registry.ts";

/** Search what the person may see: questions, dashboards, and collections. */
export const findContent = defineTool({
  name: "find_content",
  title: "Find content",
  description:
    "Finds questions, dashboards, and collections the person may see, by words in their names, a page at a time. Without words, the most recently changed come first. Read one with read_question or read_dashboard.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  askForLess: "Ask for fewer with a smaller `limit`.",
  input: findContentInput,
  output: findContentOutput,
  async handler(context, input) {
    const part = await search(context.services, context.checker, {
      q: input.words,
      type: input.kind,
      cursor: input.cursor,
      limit: input.limit ?? 10,
      // Words are looked for in descriptions only where results may hold them.
      inDescriptions: context.results === "rows",
    });
    const items = part.items.map((item) => ({
      kind: item.type,
      id: item.id,
      name: item.name,
      description: item.description,
      collectionId: item.collectionId,
      dashboardId: item.dashboardId,
    }));
    const note =
      items.length === 0 && part.nextCursor === null
        ? "Nothing found."
        : `${items.length} found${part.nextCursor === null ? "." : "; more may follow: pass nextCursor."}`;
    return { data: { items }, nextCursor: part.nextCursor, note };
  },
});
