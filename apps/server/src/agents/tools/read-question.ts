import { readQuestionInput, readQuestionOutput } from "@novi/core";
import { querySentence } from "../../content/query-sentence.ts";
import { getQuestion } from "../../content/questions.ts";
import { authorizeOnly } from "../../pipeline/run.ts";
import { scopeFor } from "../../pipeline/scope.ts";
import { appLink, toolColumn } from "../answers.ts";
import { defineTool, type ToolContext } from "../registry.ts";

/** What a saved question asks, in the product's words; null when it does not resolve. */
async function sentenceOf(context: ToolContext, questionId: string): Promise<string | null> {
  try {
    const scope = scopeFor(context.services, context.checker);
    const graph = await authorizeOnly(
      {
        services: context.services,
        subject: context.subject,
        scope,
        signal: context.signal,
        now: context.now,
      },
      { kind: "question", origin: "saved", source: { type: "question", questionId } },
    );
    const { query, resolved } = graph.root;
    return querySentence(context.services, graph, query, resolved, await scope.settings());
  } catch {
    return null;
  }
}

/** One saved question: its document, and what it asks in the product's words. */
export const readQuestion = defineTool({
  name: "read_question",
  title: "Read a question",
  description:
    "Reads one saved question the person may see: its query document, how it is drawn, the columns it answers with, its revision, and a sentence saying what it asks. To change it, draft a question that replaces it at this revision.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  whole: true,
  input: readQuestionInput,
  output: readQuestionOutput,
  async handler(context, input) {
    const question = await getQuestion(
      context.services,
      context.checker,
      context.subject,
      input.questionId,
      { remember: false },
    );
    const native = question.query.type === "native";
    return {
      data: {
        question: {
          id: question.id,
          name: question.name,
          description: question.description,
          collectionId: question.collectionId,
          dashboardId: question.dashboardId,
          dataSourceId: question.datasourceId,
          queryType: question.query.type,
          query: question.query,
          visualization: question.visualization.type,
          drawing: question.visualization,
          columns: question.resultColumns.map(toolColumn),
          revision: question.revision,
          sentence: native ? null : await sentenceOf(context, question.id),
        },
      },
      link: appLink(context.site, `/question/${question.id}`),
      note: native ? "It is written by hand." : "",
    };
  },
});
