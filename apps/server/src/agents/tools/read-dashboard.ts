import { readDashboardInput, readDashboardOutput } from "@novi/core";
import { getDashboard } from "../../content/dashboards.ts";
import { appLink } from "../answers.ts";
import { defineTool } from "../registry.ts";

/** One dashboard: its filters, tabs, cards, and the questions that belong to it. */
export const readDashboard = defineTool({
  name: "read_dashboard",
  title: "Read a dashboard",
  description:
    "Reads one dashboard the person may see: its filters, tabs, and cards (each question card's question id, and whether the person may see it), and the questions that belong to it with their query documents. Read a card's saved question with read_question. To change it, draft a dashboard that replaces it at this revision.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: readDashboardInput,
  output: readDashboardOutput,
  async handler(context, input) {
    const rows = context.results === "rows";
    const dashboard = await getDashboard(
      context.services,
      context.checker,
      context.subject,
      input.dashboardId,
      { remember: false },
    );
    const cards = dashboard.cards.map((card) => {
      const box = { id: card.id, tabId: card.tabId };
      switch (card.kind) {
        case "question":
          return {
            ...box,
            kind: "question" as const,
            questionId: card.questionId,
            available: card.question.available,
            title: card.question.available ? (card.overrides.title ?? card.question.name) : null,
            wiring: card.question.available
              ? card.wiring.map((wire) => ({ filterId: wire.parameterId, target: wire.target }))
              : [],
          };
        case "text":
          return { ...box, kind: "text" as const, text: rows ? card.text : null };
        case "heading":
          return { ...box, kind: "heading" as const, text: card.text };
        default:
          return { ...box, kind: "link" as const, url: card.url, title: card.title ?? null };
      }
    });
    const notes = rows
      ? []
      : [
          "Descriptions, the text of text cards, and SQL are left out: results here hold metadata only.",
        ];
    return {
      data: {
        dashboard: {
          id: dashboard.id,
          name: dashboard.name,
          description: rows ? dashboard.description : null,
          collectionId: dashboard.collectionId,
          revision: dashboard.revision,
          filters: dashboard.parameters.map((parameter) => ({
            id: parameter.id,
            name: parameter.name,
            slug: parameter.slug,
            type: parameter.type,
          })),
          tabs: dashboard.tabs,
          cards,
          questions: dashboard.questions.map((question) => ({
            id: question.id,
            name: question.name,
            description: rows ? question.description : null,
            query: question.query.type === "native" && !rows ? null : question.query,
            visualization: question.visualization.type,
            revision: question.revision ?? 1,
          })),
        },
      },
      link: appLink(context.site, `/dashboard/${dashboard.id}`),
      note: notes.join(" "),
    };
  },
});
