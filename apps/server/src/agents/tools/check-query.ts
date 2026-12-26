import { checkQueryInput, checkQueryOutput, isNoviError } from "@novi/core";
import { CHART_POINTS, MAX_INPUTS, outputColumns } from "@novi/query";
import { z } from "zod";
import { querySentence } from "../../content/query-sentence.ts";
import { authorizeOnly, checkOnly } from "../../pipeline/run.ts";
import { scopeFor } from "../../pipeline/scope.ts";
import { toolColumn } from "../answers.ts";
import { defineTool } from "../registry.ts";

const diagnosticsSchema = z.array(
  z.object({
    path: z.string(),
    message: z.string(),
    severity: z.enum(["error", "warning"]).optional(),
  }),
);

/** Checks a query document as running it would, and runs nothing. */
export const checkQuery = defineTool({
  name: "check_query",
  title: "Check a query",
  description: `Checks a query document as running it would, without running it: whether the person may run it, and either its problems (each with its path in the document and what is wrong) or what it asks, as a sentence in the product's words, and the columns it would answer with. Use it to correct a query before run_query or draft_question.

A query document is JSON: {"type":"structured","version":1,"datasourceId":"<id>","source":{"type":"table","schema":"<schema or null>","table":"<name>"},"stages":[{...}]}. A stage may hold "filters" (expressions that must hold), "breakouts" and "aggregations" (named expressions: {"name":"<identifier>","expr":<expression>}), "fields", "orderBy" ([{"by":<expression>,"direction":"asc"|"desc"}]; in a stage that groups, "by" is {"type":"output","name":"<name of one of its breakouts or aggregations>"}), "limit", "joins", and "custom" columns; a later stage reads the one before. Expressions: a column {"type":"column","name":"<field name>"} (add "via":["<foreign key field>"] to read a column of the table it points to), a value {"type":"literal","value":...}, or a call {"type":"call","fn":"<function>","args":[...],"options":{...}} such as {"fn":"count","args":[]}, {"fn":"sum","args":[<column>]}, {"fn":"=","args":[<column>,<value>]}, {"fn":"time-bucket","args":[<column>],"options":{"unit":"month"}}. describe_table lists the fields and the functions the engine supports.

The unit of a time-bucket is "minute", "hour", "day", "week", "month", "quarter", or "year". In "breakouts" it may also be "auto": Novi then takes the finest unit that shows the period the filters give in at most ${CHART_POINTS} points (a month where nothing says how long the period is). Use it for a chart over time unless the person asked for a unit; the "unit" of the answer's column says which it came to.

A join is {"alias":"<identifier>","strategy":"inner"|"left"|"right"|"full","source":<what it reads>,"on":<expression>}, and its columns are {"type":"column","name":"<field name>","join":"<alias>"}. It reads a table of the query's data source ({"type":"table","schema":"<schema or null>","table":"<name>"}), a table of another data source the person may run queries on (the same with "datasourceId":"<that data source's id>", given only when it is not the query's), or a saved question of any data source ({"type":"question","questionId":"<id>"}). A query that reads several data sources is read in parts, each a statement at one data source (at most ${MAX_INPUTS} parts), and Novi combines their answers. What the parts hand over together, rows times columns, is bounded by the installation's limit: one over it is refused, never cut, so filter or summarize what is read from each data source.

A query written by hand is {"type":"native","version":1,"datasourceId":"<id>","language":"<id>","text":"<the query>","tags":[...]}: "language" is one of the data source's languages as list_data_sources gives them, its first when left out; it reads that data source alone. A variable is written {{name}} in the text and declared as a tag ({"name":"<name>","kind":"value","type":"text"|"number"|"date"|"boolean"}), and its value is given to run_query as a parameter, never written into the text.`,
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  askForLess: "Check a `query` that answers with fewer columns.",
  input: checkQueryInput,
  output: checkQueryOutput,
  composes: (input) => [input.query],
  async handler(context, input) {
    try {
      const scope = scopeFor(context.services, context.checker);
      const env = {
        services: context.services,
        subject: context.subject,
        scope,
        signal: context.signal,
        now: context.now,
      };
      const spec = {
        kind: "ad-hoc" as const,
        origin: "composed" as const,
        source: { type: "query" as const, query: input.query },
      };
      // A structured query is compiled for its engine too, so what the engine cannot compute is
      // told now; SQL waits for its variables' values, which only a run has.
      const graph =
        input.query.type === "structured"
          ? await checkOnly(env, spec)
          : await authorizeOnly(env, spec);
      const resolved = graph.root.resolved;
      if (!resolved) {
        return {
          ok: true,
          data: { problems: [], sentence: null, columns: null },
          note: "The person may run it. A query written by hand is checked further only when it runs.",
        };
      }
      const warnings = resolved.diagnostics
        .filter((diagnostic) => diagnostic.severity === "warning")
        .map((diagnostic) => ({
          path: diagnostic.path,
          message: diagnostic.message,
          severity: "warning" as const,
        }));
      return {
        ok: true,
        data: {
          problems: warnings,
          sentence: querySentence(
            context.services,
            graph,
            graph.root.query,
            resolved,
            await scope.settings(),
          ),
          columns: outputColumns(resolved).map(toolColumn),
        },
        note: "It would run. Nothing was run.",
      };
    } catch (error) {
      // The query library's and the compiler's refusals, as they word them, with their paths.
      if (!isNoviError(error) || (error.code !== "invalid-query" && error.code !== "unsupported")) {
        throw error;
      }
      const listed = diagnosticsSchema.safeParse(error.details?.diagnostics);
      const problems = listed.success
        ? listed.data.map((problem) => ({
            path: problem.path,
            message: problem.message,
            severity: problem.severity ?? ("error" as const),
          }))
        : [{ path: "", message: error.message, severity: "error" as const }];
      return {
        ok: false,
        data: { problems: problems.slice(0, 50), sentence: null, columns: null },
        note: "It would not run. Correct each problem at its path, then check it again.",
      };
    }
  },
});
