import { readHistoryInput, readHistoryOutput } from "@novi/core";
import { revisionWords } from "@novi/query";
import { listHistory } from "../../content/versions.ts";
import { defineTool } from "../registry.ts";

/** A history judged for the token's reader and limits. */
export const readHistory = defineTool({
  name: "read_history",
  title: "Read history",
  description:
    "Lists a question's or dashboard's revisions newest first. Pass nextCursor to continue or choose a revision for read_version.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  whole: true,
  askForLess: "Ask for fewer revisions with a smaller `limit`.",
  input: readHistoryInput,
  output: readHistoryOutput,
  async handler(context, input) {
    const { entries, nextCursor } = await listHistory(
      context.services,
      context.checker,
      input,
      input,
    );
    return {
      data: {
        entries: entries.map((entry) => ({
          revision: entry.revision,
          at: entry.at,
          by: entry.by?.name ?? null,
          available: entry.available,
          changes: revisionWords(entry),
          comparison: entry.query,
        })),
      },
      nextCursor,
      note: !nextCursor && entries.at(-1)?.revision !== 1 ? "Earlier history is not kept." : "",
    };
  },
});
