import { NoviError, type ParameterValues } from "@novi/core";
import type { ParameterWiring } from "@novi/query";
import { and, eq } from "drizzle-orm";
import { dashboardCards } from "../db/schema.ts";
import { requireQuestionAt, visibleDashboard } from "./operations.ts";
import type { RunEnvironment } from "./run.ts";

/**
 * A dashboard's card to run by itself, as saved, with the dashboard's
 * filters through its wiring: for the dashboard at `revisions.dashboard`
 * and the card's question at `revisions.question`, each refused with its
 * error of `changed` where it has another. Refuses a value for a filter
 * the dashboard does not have. `title` is the one the card was given.
 */
export async function savedCard(
  env: RunEnvironment,
  dashboardId: string,
  cardId: string,
  revisions: { dashboard: number; question: number },
  values: ParameterValues,
  changed: { dashboard: NoviError; question: NoviError },
) {
  const dashboard = await visibleDashboard(env, dashboardId);
  if (dashboard.revision !== revisions.dashboard) throw changed.dashboard;
  const parameters = new Map(dashboard.parameters.map((parameter) => [parameter.id, parameter]));
  const unknown = Object.keys(values).find((id) => !parameters.has(id));
  if (unknown !== undefined) {
    throw new NoviError("invalid-request", `This dashboard has no filter "${unknown}".`);
  }
  const [card] = await env.services.db
    .select()
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, dashboardId), eq(dashboardCards.id, cardId)));
  if (card?.kind !== "question" || card.questionId === null) {
    throw new NoviError("not-found", "There is no such question card on this dashboard.");
  }
  const { questionId } = card;
  await requireQuestionAt(env, questionId, revisions.question, changed.question);
  const wiring: ParameterWiring[] = card.wiring.flatMap((wire) => {
    const parameter = parameters.get(wire.parameterId);
    return parameter ? [{ parameter, target: wire.target }] : [];
  });
  return {
    questionId,
    title: card.overrides.title,
    run: {
      origin: "saved" as const,
      source: { type: "question" as const, questionId },
      dashboardId,
      wiring,
    },
  };
}
