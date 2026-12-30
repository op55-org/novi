import type { Parameter, ParameterValues } from "@novi/core";
import { filteredNeeds, unmetNeed } from "@novi/query";
import { t } from "../../../i18n/index.ts";
import { Button, EmptyState } from "../../../ui/index.ts";
import type { QuestionCard } from "../document.ts";
import { needsValue } from "../filters.ts";

/**
 * A value a card's question cannot do without and has not got: the
 * filter that gives it, or, where none does, the variable of its SQL, by
 * what it is called on screen.
 */
export type CardLack = { filter: Pick<Parameter, "id" | "name"> } | { variable: string };

/**
 * What a card lacks under these filters and values, or null: a required
 * filter wired to it, or a value its SQL needs. Such a card is not asked
 * for: its run could only be refused.
 */
export function lackOf(
  card: QuestionCard,
  parameters: readonly Parameter[],
  values: ParameterValues,
): CardLack | null {
  for (const { parameterId } of card.wiring) {
    const filter = parameters.find((each) => each.id === parameterId);
    if (filter && needsValue(filter, values)) return { filter };
  }
  const needs = (card.question.available && card.question.needs) || [];
  const unmet = unmetNeed(filteredNeeds(needs, card.wiring, parameters), values);
  if (unmet === null) return null;
  return unmet.filter ? { filter: unmet.filter } : { variable: unmet.need.label };
}

/**
 * In place of a card's answer, which value it waits for, in the words of
 * what the person can do about it: choose the filter's (`onChoose`), or,
 * for whoever may edit the dashboard (`mayEdit`), see that a value comes to
 * the variable. Anyone else is told that nobody did.
 */
export function CardNeeds({
  lack,
  mayEdit = false,
  onChoose,
}: {
  lack: CardLack;
  mayEdit?: boolean;
  onChoose?: ((filterId: string) => void) | undefined;
}) {
  if (!("filter" in lack)) {
    return (
      <EmptyState
        size="compact"
        align="center"
        title={
          mayEdit
            ? t("{variable} needs a value", { variable: lack.variable })
            : t("This question needs a value nobody set here")
        }
        description={
          mayEdit ? t("Connect a filter to it, or give it a default in the question.") : undefined
        }
        headingLevel={3}
      />
    );
  }
  const { id, name } = lack.filter;
  return (
    <EmptyState
      size="compact"
      align="center"
      title={t("{filter} needs a value", { filter: name })}
      headingLevel={3}
      action={
        onChoose ? <Button onClick={() => onChoose(id)}>{t("Choose a value")}</Button> : undefined
      }
    />
  );
}
