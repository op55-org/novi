import {
  AUTO_VISUALIZATION,
  checkQuestionSize,
  draftQuestionInput,
  draftQuestionOutput,
  type Query,
} from "@novi/core";
import { outputColumns } from "@novi/query";
import { eq } from "drizzle-orm";
import { draftingChecker } from "../../access/checker.ts";
import { requireWritableCollection } from "../../content/collections.ts";
import { querySentence } from "../../content/query-sentence.ts";
import { getQuestion, requireOwnSources } from "../../content/questions.ts";
import { dataSources } from "../../db/schema.ts";
import { authorizeOnly } from "../../pipeline/run.ts";
import { scopeFor } from "../../pipeline/scope.ts";
import { toolColumn } from "../answers.ts";
import { saveDraft } from "../drafts.ts";
import { defineTool, refuse } from "../registry.ts";

/** Saves a draft of a question for the person to open and save. */
export const draftQuestion = defineTool({
  name: "draft_question",
  title: "Draft a question",
  description:
    "Saves a draft of a question (a name, a query document as check_query takes it, and optionally how it is drawn), new or replacing a saved one at the revision read, after checking it as saving it would. A query that is not written by hand may join tables and saved questions of other data sources the person may run queries on; one written by hand reads its own data source alone, in one of its languages. Nothing is saved for anyone to see: answer the person with the draft's link, which opens it in Novi as unsaved changes for them to look over and save. A person may have 100 drafts they have not opened; one nobody opens for 30 days is removed.",
  scope: "drafts:write",
  discloses: "metadata",
  effects: { readOnly: false, idempotent: false },
  input: draftQuestionInput,
  output: draftQuestionOutput,
  composes: (input) => [input.query],
  async handler(context, input) {
    const { services, subject } = context;
    // Judged as the person will save it, within this token's data sources and collections.
    const checker = draftingChecker(services, context.checker);
    const [source] = await services.db
      .select({ id: dataSources.id })
      .from(dataSources)
      .where(eq(dataSources.id, input.query.datasourceId));
    if (!source || !(await checker.hasAnyDataAccess(source.id))) {
      throw refuse(
        "not-found",
        "There is no such data source, or the person this token acts for may not use it.",
      );
    }
    const visualization = input.visualization ?? AUTO_VISUALIZATION;
    checkQuestionSize(input.name, { query: input.query, visualization });
    const scope = scopeFor(services, checker);
    const graph = await authorizeOnly(
      {
        services,
        subject: checker.subject,
        scope,
        signal: context.signal,
        now: context.now,
      },
      {
        kind: "ad-hoc",
        origin: "composed",
        source: { type: "query", query: input.query },
        replaces: input.replaces?.questionId,
      },
    );
    let stored: Query | undefined;
    if (input.replaces) {
      const question = await getQuestion(services, checker, subject, input.replaces.questionId, {
        remember: false,
      });
      if (question.query.type === "native") {
        throw refuse(
          "unsupported",
          "That question is written by hand, which a draft cannot replace yet. Draft a new question instead.",
        );
      }
      if (question.dashboardId !== null) {
        throw refuse(
          "invalid-request",
          "That question belongs to a dashboard and is saved with it. Draft the dashboard instead.",
        );
      }
      if (!question.actions.edit || !question.canEditQuery) {
        throw refuse(
          "forbidden",
          "The person this token acts for may not change that question, or this token may not write where it is.",
        );
      }
      stored = question.query;
    } else {
      await requireWritableCollection(checker, input.collectionId ?? subject.personalCollectionId);
    }
    requireOwnSources(input.query, graph, { dashboardId: null, stored });
    const draft = await saveDraft(
      context,
      {
        kind: "question",
        document: {
          name: input.name,
          description: input.description ?? null,
          query: input.query,
          visualization,
        },
      },
      input.replaces ? { id: input.replaces.questionId, revision: input.replaces.revision } : null,
      input.replaces ? null : (input.collectionId ?? null),
    );
    const { query, resolved } = graph.root;
    return {
      draft,
      data: {
        // SQL is given as it was drafted; only what was built says itself in a sentence.
        sentence: resolved
          ? querySentence(services, graph, query, resolved, await scope.settings())
          : null,
        columns: resolved ? outputColumns(resolved).map(toolColumn) : [],
      },
      note: "Saved as a draft for the person, and for no one else. Give them the link to open it.",
    };
  },
});
