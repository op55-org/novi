import "./columns.css";
import type { Parameter } from "@novi/core";
import { ChevronRight } from "lucide-react";
import { Collapsible } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Field, LinkButton, movedOn, Select } from "../../../ui/index.ts";
import { cardTitle, type QuestionCard } from "../document.ts";
import type { EditorAction } from "../editor.ts";
import { targetKey } from "../wiring.ts";
import type { DashboardColumn, Exception, FilterCard, Filtered } from "./columns.ts";

/** The choice of no column; never a target's key. */
const NOT_FILTERED = "none";

export interface FilterQuestionsProps {
  parameter: Parameter;
  /** The question cards, in reading order. */
  cards: readonly QuestionCard[];
  /** The same cards, with what the filter can be wired to on each. */
  read: readonly FilterCard[];
  filtered: Filtered;
  /** Reads again what could not be read. */
  onRetry: () => void;
  dispatch: (action: EditorAction) => void;
}

/**
 * What a filter filters card by card, folded under how many of them it
 * filters. It opens by itself when a card stands out (`Exception`), and
 * then stays as the person leaves it: mending the last one closes nothing.
 */
export function FilterQuestions({
  parameter,
  cards,
  read,
  filtered,
  onRetry,
  dispatch,
}: FilterQuestionsProps) {
  const { exceptions, count } = filtered;
  const differs = exceptions.size > 0;
  const [open, setOpen] = useState(differs);
  useEffect(() => {
    if (differs) setOpen(true);
  }, [differs, filtered.column?.id]);
  const reach = { count, total: cards.length };
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="dash-questions">
      <Collapsible.Trigger className="dash-questions__toggle">
        <ChevronRight aria-hidden />
        {t("Questions")}
        <span className="dash-questions__count">{t("{count} of {total}", reach)}</span>
      </Collapsible.Trigger>
      <Collapsible.Content className="dash-wiring">
        {cards.map((card, index) => (
          <WireRow
            key={card.id}
            card={card}
            parameter={parameter}
            read={read[index]}
            exception={exceptions.get(card.id)}
            filtered={filtered}
            onRetry={onRetry}
            dispatch={dispatch}
          />
        ))}
        {cards.length === 0 ? (
          <p className="dash-wiring__none">{t("No questions on this dashboard yet.")}</p>
        ) : null}
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

/** What is said under a choice of another column than the filter's, whose name alone may not tell. */
function otherWords({ name, of }: DashboardColumn): string {
  return of === undefined
    ? t("Filtered by {column}", { column: name })
    : t("Filtered by {column} of {table}", { column: name, table: of });
}

/** One card: the column the filter filters there, each where it has several, or "Not filtered". */
function WireRow({
  card,
  parameter,
  read,
  exception,
  filtered,
  onRetry,
  dispatch,
}: {
  card: QuestionCard;
  parameter: Parameter;
  read: FilterCard | undefined;
  exception: Exception | undefined;
  filtered: Filtered;
  onRetry: () => void;
  dispatch: (action: EditorAction) => void;
}) {
  const choices = read?.targets?.filter((choice) => choice.fits(parameter));
  const failure = read?.failure;
  const title = cardTitle(card) ?? t("A question you don't have access to");
  const wires = card.wiring.filter((each) => each.parameterId === parameter.id);
  const firstId = useId();
  const lines = useRef(wires.length);
  useEffect(() => {
    // The line the keyboard was on goes with its connection: the card's first has it then.
    if (wires.length < lines.current && !movedOn()) document.getElementById(firstId)?.focus();
    lines.current = wires.length;
  }, [wires.length, firstId]);
  if (card.question.available && choices === undefined && failure !== undefined) {
    return (
      <Field
        label={title}
        error={
          <>
            {failure} <LinkButton onClick={onRetry}>{t("Retry")}</LinkButton>
          </>
        }
      >
        <Select
          value={NOT_FILTERED}
          disabled
          onValueChange={() => {}}
          options={[
            { value: NOT_FILTERED, label: wires.length > 0 ? t("Connected") : t("Not filtered") },
          ]}
        />
      </Field>
    );
  }
  if (!card.question.available || choices === undefined) {
    return (
      <Field label={title}>
        <Select
          value={NOT_FILTERED}
          disabled
          onValueChange={() => {}}
          options={[
            {
              value: NOT_FILTERED,
              label: card.question.available
                ? t("Loading…")
                : wires.length > 0
                  ? t("Filtered")
                  : t("Not filtered"),
            },
          ]}
        />
      </Field>
    );
  }
  if (choices.length === 0 && wires.length === 0) {
    return (
      <Field label={title}>
        <Select
          value={NOT_FILTERED}
          disabled
          onValueChange={() => {}}
          options={[{ value: NOT_FILTERED, label: t("No matching column") }]}
        />
      </Field>
    );
  }
  const ways =
    exception?.kind === "ways" && filtered.column
      ? t("There is more than one way to {column} here. Choose one.", {
          column: filtered.column.name,
        })
      : undefined;
  return (wires.length > 0 ? wires : [undefined]).map((wire, index) => {
    const current = wire ? targetKey(wire.target) : NOT_FILTERED;
    const column = wire && filtered.columnOf(card.id, wire.target);
    const known = choices.some((choice) => targetKey(choice.target) === current);
    const options = [
      { value: NOT_FILTERED, label: t("Not filtered") },
      ...choices.map((choice) => ({ value: targetKey(choice.target), label: choice.label })),
      ...(wire && !known ? [{ value: current, label: t("No longer matches") }] : []),
    ];
    return (
      <Field
        // By its place, so the control stays, with the keyboard, as its column changes.
        key={index}
        id={index === 0 ? firstId : undefined}
        label={
          index === 0 ? title : t("{question} ({number})", { question: title, number: index + 1 })
        }
        help={known && column && column !== filtered.column ? otherWords(column) : ways}
      >
        <Select
          value={current}
          onValueChange={(next) => {
            const target = choices.find((choice) => targetKey(choice.target) === next)?.target;
            if (next !== NOT_FILTERED && !target) return;
            dispatch({
              type: "wire",
              parameterId: parameter.id,
              cardId: card.id,
              ...(wire ? { from: wire.target } : {}),
              target: target ?? null,
            });
          }}
          options={options}
        />
      </Field>
    );
  });
}
