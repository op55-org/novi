import {
  type Parameter,
  type ParameterTarget,
  parameterIssue,
  parameterOperator,
} from "@novi/core";
import { hasValue, outsideList, parameterValuesFor } from "@novi/query";
import { ArrowLeft, ArrowRight, Trash2 } from "lucide-react";
import { useState } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Field,
  FieldSet,
  IconButton,
  LinkButton,
  Notice,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  Switch,
  TextField,
} from "../../../ui/index.ts";
import type { ValuesSource } from "../../filters/index.ts";
import { Drawer } from "../Drawer.tsx";
import { cardTitle, type QuestionCard } from "../document.ts";
import type { EditorAction } from "../editor.ts";
import { slugFor } from "../filters.ts";

import { type TargetChoice, targetKey } from "../wiring.ts";
import { FilterControl } from "./FilterControl.tsx";
import { operatorsOf, valueWords } from "./words.ts";

export interface FilterSettingsProps {
  parameter: Parameter;
  /** Every filter of the draft, for its place among them and unique names. */
  parameters: readonly Parameter[];
  /** Whether it is saved already: its address name then stays, so links to the dashboard keep working. */
  saved: boolean;
  /** The question cards, in reading order. */
  cards: readonly QuestionCard[];
  /** What it can be wired to on each card, by card id; absent while a card's question loads. */
  targets: ReadonlyMap<string, readonly TargetChoice[]>;
  /** Why a card's question could not be read, by card id; it is then not loading. */
  failures: ReadonlyMap<string, string>;
  /** Reads again what could not be read. */
  onRetry: () => void;
  /** Why saving refused it, if it did. */
  error: string | undefined;
  source: ValuesSource | null;
  dispatch: (action: EditorAction) => void;
  onClose: () => void;
  /** The report's zone, the one its answers are in: dates and times are written in it. */
  timeZone: string;
}

/** The choice of no column; never a target's key. */
const NOT_FILTERED = "none";

/**
 * A filter's settings while editing: its name, how it compares, whether it
 * takes several values or must have one, its default, and, card by card,
 * the column it filters there or "Not filtered".
 */
export function FilterSettings({
  parameter,
  parameters,
  saved,
  cards,
  targets,
  failures,
  onRetry,
  error,
  source,
  dispatch,
  onClose,
  timeZone,
}: FilterSettingsProps) {
  const [defaultOpen, setDefaultOpen] = useState(false);
  const index = parameters.findIndex((each) => each.id === parameter.id);
  const change = (next: Partial<Omit<Parameter, "id" | "type">>, merge?: string) =>
    dispatch({
      type: "change-parameter",
      id: parameter.id,
      change: next,
      ...(merge ? { merge } : {}),
    });
  const operators = operatorsOf(parameter.type);
  const operator = parameterOperator(parameter);
  // What a save would refuse of it is said at the setting to change, or above them all.
  const issue = parameterIssue(parameter);
  const issueAt = (field: string) => (issue?.path[0] === field ? issue.message : undefined);
  const wrong = operators.some((each) => each.value === operator) ? undefined : issueAt("operator");
  const defaultError =
    issueAt("default") ??
    (outsideList(parameter, parameter.default)
      ? t("This default is not in the list. Choose another value or clear it.")
      : undefined);
  const above = error ?? (wrong || issueAt("default") ? undefined : issue?.message);
  const defaultWords = valueWords(parameter, parameter.default ?? null, timeZone);

  return (
    <Drawer
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={parameter.name}
      footer={
        <>
          <IconButton
            size="compact"
            label={t("Move earlier")}
            icon={<ArrowLeft />}
            disabled={index <= 0}
            onClick={() => dispatch({ type: "move-parameter", id: parameter.id, to: index - 1 })}
          />
          <IconButton
            size="compact"
            label={t("Move later")}
            icon={<ArrowRight />}
            disabled={index === parameters.length - 1}
            onClick={() => dispatch({ type: "move-parameter", id: parameter.id, to: index + 1 })}
          />
          <Button
            size="compact"
            variant="quiet"
            icon={<Trash2 aria-hidden />}
            className="dash-drawer__end"
            onClick={() => {
              dispatch({ type: "remove-parameter", id: parameter.id });
              onClose();
            }}
          >
            {t("Remove filter")}
          </Button>
        </>
      }
    >
      {above ? (
        <Notice tone="danger" role="alert">
          {above}
        </Notice>
      ) : null}
      <Field label={t("Name")}>
        <TextField
          value={parameter.name}
          maxLength={255}
          onChange={(event) => {
            const name = event.target.value;
            if (name.trim() === "") return;
            const taken = parameters
              .filter((each) => each.id !== parameter.id)
              .map((each) => each.slug);
            change(saved ? { name } : { name, slug: slugFor(name, taken) }, "name");
          }}
        />
      </Field>
      {operators.length > 0 ? (
        <Field label={t("Condition")} error={wrong}>
          <Select
            value={operator}
            onValueChange={(next) => {
              const chosen = operators.find((each) => each.value === next)?.value;
              // A default made for another condition may not fit this one.
              if (chosen)
                change({ operator: chosen === "equals" ? undefined : chosen, default: undefined });
            }}
            options={operators}
          />
        </Field>
      ) : null}
      {parameterValuesFor(parameter).several || issueAt("multiple") ? (
        <Switch
          checked={parameter.multiple === true}
          onCheckedChange={(multiple) => change({ multiple, default: undefined })}
        >
          {t("Several values")}
        </Switch>
      ) : null}
      <Switch
        checked={parameter.required === true}
        onCheckedChange={(required) => change({ required })}
      >
        {t("Required")}
      </Switch>
      <Field label={t("Default")} error={defaultError}>
        <Popover open={defaultOpen} onOpenChange={setDefaultOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="dash-filter dash-filter--field"
              data-set={defaultWords ? "" : undefined}
            >
              <span className="dash-filter__value">{defaultWords || t("None")}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent className="dash-filter__popover" aria-label={t("Default")}>
            <FilterControl
              parameter={parameter}
              value={parameter.default ?? null}
              timeZone={timeZone}
              source={source}
              applyLabel={t("Use as default")}
              onApply={(value) => {
                setDefaultOpen(false);
                change({ default: hasValue(value) ? value : undefined });
              }}
            />
          </PopoverContent>
        </Popover>
      </Field>
      <FieldSet legend={t("Questions")}>
        <div className="dash-wiring">
          {cards.map((card) => (
            <WireRow
              key={card.id}
              card={card}
              parameter={parameter}
              choices={targets.get(card.id)}
              failure={failures.get(card.id)}
              onRetry={onRetry}
              dispatch={dispatch}
            />
          ))}
          {cards.length === 0 ? (
            <p className="dash-wiring__none">{t("No questions on this dashboard yet.")}</p>
          ) : null}
        </div>
      </FieldSet>
    </Drawer>
  );
}

/** One card: the column the filter filters there, or "Not filtered". */
function WireRow({
  card,
  parameter,
  choices,
  failure,
  onRetry,
  dispatch,
}: {
  card: QuestionCard;
  parameter: Parameter;
  choices: readonly TargetChoice[] | undefined;
  failure: string | undefined;
  onRetry: () => void;
  dispatch: (action: EditorAction) => void;
}) {
  const title = cardTitle(card) ?? t("A question you don't have access to");
  const wire = card.wiring.find((each) => each.parameterId === parameter.id);
  const current = wire ? targetKey(wire.target) : NOT_FILTERED;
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
          options={[{ value: NOT_FILTERED, label: wire ? t("Filtered") : t("Not filtered") }]}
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
              label: !card.question.available
                ? wire
                  ? t("Filtered")
                  : t("Not filtered")
                : t("Loading…"),
            },
          ]}
        />
      </Field>
    );
  }
  if (choices.length === 0 && !wire) {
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
  const known = choices.some((choice) => targetKey(choice.target) === current);
  const options = [
    { value: NOT_FILTERED, label: t("Not filtered") },
    ...choices.map((choice) => ({ value: targetKey(choice.target), label: choice.label })),
    ...(wire && !known ? [{ value: current, label: t("A column it no longer has") }] : []),
  ];
  return (
    <Field label={title}>
      <Select
        value={current}
        onValueChange={(next) => {
          const target: ParameterTarget | null =
            next === NOT_FILTERED
              ? null
              : (choices.find((choice) => targetKey(choice.target) === next)?.target ?? null);
          if (next !== NOT_FILTERED && target === null) return;
          dispatch({ type: "wire", parameterId: parameter.id, cardId: card.id, target });
        }}
        options={options}
      />
    </Field>
  );
}
