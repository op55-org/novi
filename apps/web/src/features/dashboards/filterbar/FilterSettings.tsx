import { type Parameter, parameterIssue } from "@novi/core";
import {
  hasValue,
  outsideColumns,
  outsideList,
  type ParameterSource,
  parameterValuesFor,
} from "@novi/query";
import { ArrowLeft, ArrowRight, Trash2 } from "lucide-react";
import { useState } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Field,
  IconButton,
  Notice,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  Switch,
  TextField,
} from "../../../ui/index.ts";
import { useEveryValue, type ValuesSource } from "../../filters/index.ts";
import { Drawer } from "../Drawer.tsx";
import type { QuestionCard } from "../document.ts";
import type { EditorAction, FilterChange } from "../editor.ts";
import { slugFor } from "../filters.ts";
import type { CardQuestions } from "../questions.ts";
import { ColumnField } from "./ColumnField.tsx";
import { filteredBy } from "./columns.ts";
import { FilterControl } from "./FilterControl.tsx";
import { FilterQuestions } from "./FilterQuestions.tsx";
import { OwnList } from "./OwnList.tsx";
import { type ColumnChosen, useFilterCards } from "./useFilterCards.ts";
import { asksSo, conditionsOf, sourcesOf, valueWords } from "./words.ts";

export interface FilterSettingsProps {
  parameter: Parameter;
  /** Its own list as it was left for another source (`SetAside`); undefined when there is none. */
  leftList: Parameter["values"];
  /** Every filter of the draft, for its place among them and unique names. */
  parameters: readonly Parameter[];
  /** Whether it is saved already: its address name then stays, so links to the dashboard keep working. */
  saved: boolean;
  /** The question cards, in reading order. */
  cards: readonly QuestionCard[];
  /** What is read of their questions, for what it can be wired to on each. */
  questions: CardQuestions;
  /** Why saving refused it, if it did. */
  error: string | undefined;
  source: ValuesSource | null;
  dispatch: (action: EditorAction) => void;
  /** Told of a column chosen, for the cards whose questions come later (`useLateWires`). */
  onChosen: (chosen: ColumnChosen) => void;
  onClose: () => void;
  /** The report's zone, the one its answers are in: dates and times are written in it. */
  timeZone: string;
}

type Values = NonNullable<Parameter["values"]>;
type OwnValues = Extract<Values, { source: "list" }>;

/** The list a filter starts one of its own with: its default's values, so the default is in it. */
function startingList(parameter: Parameter): OwnValues {
  const { values: _values, ...free } = parameter;
  const input = parameterValuesFor(free);
  const choices = new Map(
    input
      .choices(input.read(parameter.default ?? null))
      .map((value) => [input.key(value), typeof value === "boolean" ? String(value) : value]),
  );
  return { source: "list", options: [...choices.values()].map((value) => ({ value })) };
}

/**
 * A filter's settings while editing: its name, the column it filters, how
 * it compares, where its choices come from (with the list, when it is its
 * own), whether it takes several values or must have one, its default,
 * and, folded, what it filters card by card.
 */
export function FilterSettings({
  parameter,
  leftList,
  parameters,
  saved,
  cards,
  questions,
  error,
  source,
  dispatch,
  onChosen,
  onClose,
  timeZone,
}: FilterSettingsProps) {
  const [defaultOpen, setDefaultOpen] = useState(false);
  const index = parameters.findIndex((each) => each.id === parameter.id);
  const { cards: read, columns } = useFilterCards(cards, questions);
  const filtered = filteredBy(parameter, read, columns);
  const change = (next: FilterChange, merge?: string) =>
    dispatch({
      type: "change-parameter",
      id: parameter.id,
      change: next,
      ...(merge ? { merge } : {}),
    });
  const input = parameterValuesFor(parameter);
  const own = parameter.values?.source === "list" ? parameter.values : undefined;
  const takeFrom = (from: ParameterSource) => {
    if (from === input.from) return;
    const values: Record<ParameterSource, Values | undefined> = {
      targets: { source: "targets" },
      list: leftList ?? startingList(parameter),
      typed: undefined,
    };
    change({ values: values[from] });
  };
  const conditions = conditionsOf(parameter.type);
  const condition = conditions.find((each) => asksSo(parameter, each));
  // What a save would refuse of it is said at the setting to change, or above them all.
  const issue = parameterIssue(parameter);
  const issueAt = (field: string) => (issue?.path[0] === field ? issue.message : undefined);
  const wrong = condition ? undefined : issueAt("operator");
  const defaultError =
    issueAt("default") ??
    (outsideList(parameter, parameter.default)
      ? t("This default is not in the list. Choose another value or clear it.")
      : undefined);
  // Known only once everything its columns hold is, and asked for only with a default to look for.
  const held = useEveryValue(
    input.from === "targets" && hasValue(parameter.default) ? source : null,
  );
  const missing = held !== undefined && outsideColumns(parameter, parameter.default, held);
  const listed = issue?.path[0] === "values";
  // That the list holds nothing is said where the first choice is added.
  const listIssue =
    issue && listed ? { index: Number(issue.path[2] ?? 0), message: issue.message } : undefined;
  const above = error ?? (wrong || listed || issueAt("default") ? undefined : issue?.message);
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
      <ColumnField
        parameter={parameter}
        parameters={parameters}
        saved={saved}
        cards={read}
        columns={columns}
        filtered={filtered}
        onRetry={() => questions.retry()}
        dispatch={dispatch}
        onChosen={onChosen}
      />
      {conditions.length > 0 ? (
        <Field label={t("Condition")} error={wrong}>
          <Select
            value={condition?.value ?? null}
            onValueChange={(next) => {
              const chosen = conditions.find((each) => each.value === next);
              // A default made for another condition may not fit this one.
              if (chosen) change({ ...chosen.asks, default: undefined });
            }}
            options={conditions}
          />
        </Field>
      ) : null}
      <Field label={t("Choices")}>
        <Select
          value={input.from}
          onValueChange={(next) => {
            const from = input.sources.find((each) => each === next);
            if (from) takeFrom(from);
          }}
          options={sourcesOf(parameter)}
        />
      </Field>
      {own ? (
        <OwnList
          key={parameter.id}
          parameter={parameter}
          options={own.options}
          issue={listIssue}
          timeZone={timeZone}
          onChange={(options, merge) => change({ values: { source: "list", options } }, merge)}
        />
      ) : null}
      {input.several || issueAt("multiple") ? (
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
      <Field
        label={t("Default")}
        error={defaultError}
        help={
          missing && !defaultError
            ? t("Not among the values of its columns now. The filter still starts with it.")
            : undefined
        }
      >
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
      <FilterQuestions
        key={`questions ${parameter.id}`}
        parameter={parameter}
        cards={cards}
        read={read}
        filtered={filtered}
        onRetry={() => questions.retry()}
        dispatch={dispatch}
      />
    </Drawer>
  );
}
