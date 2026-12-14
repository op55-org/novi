import { type Dashboard, readDashboardInput, readDashboardOutput } from "@novi/core";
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
    const dashboard = await getDashboard(
      context.services,
      context.checker,
      context.subject,
      input.dashboardId,
      { remember: false },
    );
    return {
      data: {
        dashboard: {
          id: dashboard.id,
          ...dashboardContent(dashboard),
          collectionId: dashboard.collectionId,
          revision: dashboard.revision,
        },
      },
      link: appLink(context.site, `/dashboard/${dashboard.id}`),
      note: "",
    };
  },
});

/** Content common to a dashboard and one version of it, under the same disclosure rules. */
export function dashboardContent(
  dashboard: Pick<
    Dashboard,
    "cards" | "name" | "description" | "parameters" | "tabs" | "questions"
  >,
) {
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
          drawing: card.question.available ? (card.overrides.visualization ?? null) : null,
          wiring: card.question.available
            ? card.wiring.map((wire) => ({ filterId: wire.parameterId, target: wire.target }))
            : [],
        };
      case "text":
        return { ...box, kind: "text" as const, text: card.text };
      case "heading":
        return { ...box, kind: "heading" as const, text: card.text };
      default:
        return { ...box, kind: "link" as const, url: card.url, title: card.title ?? null };
    }
  });
  return {
    name: dashboard.name,
    description: dashboard.description,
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
      description: question.description,
      query: question.query,
      visualization: question.visualization.type,
      drawing: question.visualization,
      revision: question.revision ?? 1,
    })),
  };
}
