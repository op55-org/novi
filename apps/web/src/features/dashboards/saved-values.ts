import {
  type Parameter,
  type ParameterValue,
  type ParameterValues,
  type Query,
  runRoutes,
} from "@novi/core";
import { hasValue, sameExpr } from "@novi/query";
import { call } from "../../api/index.ts";
import { fieldValuesSource, type ValuesSource } from "../filters/index.ts";
import type { DashboardDraft, QuestionCard } from "./document.ts";
import type { CardQuestions } from "./questions.ts";
import { sameTarget, targetsFor } from "./wiring.ts";

interface Editing {
  saved: DashboardDraft;
  cards: readonly QuestionCard[];
  questions: CardQuestions["byId"];
  unsaved: ReadonlyMap<string, Query>;
}

/** Whether the saved values route would still read this filter and the same columns. */
function asSaved(parameter: Parameter, edit: Editing): boolean {
  if (
    !sameExpr(
      parameter,
      edit.saved.parameters.find((p) => p.id === parameter.id),
    )
  )
    return false;
  const wires = (cards: DashboardDraft["cards"] | readonly QuestionCard[]) =>
    cards
      .flatMap((card) =>
        card.kind === "question"
          ? card.wiring
              .filter((w) => w.parameterId === parameter.id)
              .map((w) => ({ id: card.id, questionId: card.questionId, target: w.target }))
          : [],
      )
      .sort((a, b) => a.id.localeCompare(b.id));
  const current = wires(edit.cards);
  return (
    !current.some((w) => edit.unsaved.has(w.questionId)) &&
    sameExpr(current, wires(edit.saved.cards))
  );
}

/**
 * The filter bar, editor and subscriptions use the same choices. A fixed
 * list is already complete. Only a draft asking a different question of
 * the data needs the first wired field under the editor's own access.
 */
export function filterValuesSource(
  dashboardId: string,
  parameter: Parameter,
  values: ParameterValues,
  edit?: Editing,
): ValuesSource | null {
  if (!parameter.values) return null;
  if (parameter.values.source === "list") return parameter.values;
  if (edit && !asSaved(parameter, edit)) {
    for (const card of edit.cards) {
      const entry = edit.questions.get(card.questionId);
      if (!entry?.metadata) continue;
      for (const wire of card.wiring) {
        if (wire.parameterId !== parameter.id) continue;
        const choice = targetsFor(entry.question, entry.metadata, parameter.type).find((each) =>
          sameTarget(each.target, wire.target),
        );
        const field = choice?.field ? entry.metadata.field(choice.field) : undefined;
        const source = fieldValuesSource(field);
        if (source) return { ...source, whole: true };
      }
    }
    return null;
  }
  const others = Object.fromEntries(Object.entries(values).filter(([id]) => id !== parameter.id));
  return {
    key: ["dashboard-values", dashboardId, parameter.id, others],
    whole: true,
    list: (text, limit, signal) =>
      call(
        runRoutes.parameterValues,
        {
          params: { id: dashboardId, parameterId: parameter.id },
          body: { ...(text ? { search: text } : {}), limit, parameters: others },
        },
        { signal },
      ),
  };
}

/** A value kept from a different list stays visible until the person clears or replaces it. */
export function outsideList(parameter: Parameter, value: ParameterValue | undefined): boolean {
  if (parameter.values?.source !== "list" || !hasValue(value)) return false;
  const allowed = new Set(parameter.values.options.map((option) => String(option.value)));
  return (Array.isArray(value) ? value : [value]).some((item) => !allowed.has(String(item)));
}
