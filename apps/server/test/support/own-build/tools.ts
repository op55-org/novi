import { call, DATA_FIELD, holds, idSchema, toolNoteSchema } from "@novi/core";
import { defineTool, refuse, runForCall } from "@novi/server";
import { z } from "zod";

/** A tool that answers from what it is given. */
export const whoAmI = defineTool({
  name: "who_am_i",
  title: "Who am I",
  description: "Says whom this token acts for, and what it may do.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({}),
  output: z.strictObject({
    data: z.strictObject({
      name: holds("name", z.string()),
      scopes: holds("structure", z.array(z.string())),
    }),
  }),
  async handler(context) {
    return {
      data: { name: context.subject.name, scopes: [...context.subject.invocation.scopes] },
    };
  },
});

/** A tool that reads a data source: through `runForCall`, so as the person, within every limit. */
export const countRows = defineTool({
  name: "count_rows",
  title: "Count rows",
  description: "Counts the rows of a table the person may query.",
  scope: "data:read",
  discloses: "rows",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({ datasourceId: idSchema, table: z.string() }),
  output: z.strictObject({
    data: z.strictObject({ rows: holds("rows", z.number().nullable()) }).describe(DATA_FIELD),
    note: toolNoteSchema,
  }),
  async handler(context, { datasourceId, table }) {
    if (table === "") throw refuse("invalid-request", "Name the table to count.");
    return runForCall(
      context,
      {
        query: {
          type: "structured",
          version: 1,
          datasourceId,
          source: { type: "table", schema: null, table },
          stages: [{ aggregations: [{ name: "rows", expr: call("count", []) }] }],
        },
      },
      ({ rows: [row] }) => ({ data: { rows: Number(row?.[0] ?? 0) }, note: "Counted." }),
    );
  },
});
