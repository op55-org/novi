import { readVersionInput, readVersionOutput } from "@novi/core";
import { readVersion as versionOf } from "../../content/versions.ts";
import { toolColumn } from "../answers.ts";
import { defineTool } from "../registry.ts";
import { dashboardContent, withinCall } from "./read-dashboard.ts";

/** One revision, with the disclosure of a read of the current thing. */
export const readVersion = defineTool({
  name: "read_version",
  title: "Read a version",
  description:
    "Reads one revision of a question or dashboard by id and revision from read_history. Runs no queries.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  whole: true,
  input: readVersionInput,
  output: readVersionOutput,
  async handler(context, input) {
    const version = await versionOf(context.services, context.checker, input, input.revision);
    const made = { revision: version.revision, at: version.at, by: version.by?.name ?? null };
    if (version.kind === "question") {
      const { name, description, query, visualization, resultColumns } = version.question;
      return {
        data: {
          ...made,
          question: {
            name,
            description,
            dataSourceId: query.datasourceId,
            queryType: query.type,
            query,
            visualization: visualization.type,
            drawing: visualization,
            columns: resultColumns.map(toolColumn),
            sentence: version.sentence,
          },
          dashboard: null,
        },
        note: "",
      };
    }
    const board = version.dashboard;
    return withinCall(context, dashboardContent(board), (content, leftOut) => ({
      data: {
        ...made,
        question: null,
        dashboard: {
          ...content,
          filters: content.filters.map((filter, i) => ({
            ...filter,
            default: board.parameters[i]?.default ?? null,
          })),
          layout: board.cards.map(({ id, x, y, w, h }) => ({ id, x, y, w, h })),
        },
      },
      note: leftOut && `${leftOut} Read each with read_version, by its id and revision.`,
    }));
  },
});
