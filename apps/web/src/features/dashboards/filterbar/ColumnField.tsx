import "./columns.css";
import { newId, type Parameter } from "@novi/core";
import { ChevronsUpDown } from "lucide-react";
import { useState } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Field,
  Popover,
  PopoverContent,
  PopoverTrigger,
  useFieldControl,
} from "../../../ui/index.ts";
import type { EditorAction } from "../editor.ts";
import { ColumnList } from "./ColumnList.tsx";
import {
  type DashboardColumn,
  type FilterCard,
  type Filtered,
  filterMoved,
  isLoading,
} from "./columns.ts";
import type { ColumnChosen } from "./useFilterCards.ts";

export interface ColumnFieldProps {
  parameter: Parameter;
  parameters: readonly Parameter[];
  /** Whether it is saved already. */
  saved: boolean;
  cards: readonly FilterCard[];
  columns: readonly DashboardColumn[];
  filtered: Filtered;
  onRetry: () => void;
  dispatch: (action: EditorAction) => void;
  onChosen: (chosen: ColumnChosen) => void;
}

/**
 * The column a filter filters, which opens the dashboard's columns: another
 * one rewires every card in one step of undo. A saved filter may be on
 * cards the person may not see, whose wires a save keeps as they are, so
 * with such a card on the dashboard it stays on its column.
 */
export function ColumnField(props: ColumnFieldProps) {
  const fixed = props.saved && props.cards.some((card) => card.question === undefined);
  return (
    <Field
      label={t("Column")}
      help={fixed ? t("It may filter a question you can't see. Add another filter.") : undefined}
    >
      <Trigger {...props} fixed={fixed} />
    </Field>
  );
}

function Trigger({
  parameter,
  parameters,
  saved,
  cards,
  columns,
  filtered,
  onRetry,
  dispatch,
  onChosen,
  fixed,
}: ColumnFieldProps & { fixed: boolean }) {
  const [open, setOpen] = useState(false);
  const field = useFieldControl({});
  const { column } = filtered;
  const unread = cards.some(
    (card) => isLoading(card) && card.wiring.some((wire) => wire.parameterId === parameter.id),
  );
  const none = unread
    ? t("Loading…")
    : filtered.columns.length > 1
      ? t("Several columns")
      : t("Choose a column");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          id={field.id}
          role="combobox"
          aria-expanded={open}
          disabled={fixed}
          aria-describedby={field["aria-describedby"]}
          className="ui-input ui-input--trigger"
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          {column ? (
            <span>{column.name}</span>
          ) : (
            <span className={filtered.columns.length > 1 ? undefined : "ui-input__placeholder"}>
              {none}
            </span>
          )}
          {column ? (
            <span className="dash-column__table">{column.detail ?? column.group}</span>
          ) : null}
          <ChevronsUpDown aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent className="dash-columns__popover" aria-label={t("Column")}>
        <ColumnList
          cards={cards}
          columns={columns}
          current={parameter}
          selected={column}
          onRetry={onRetry}
          onChoose={(offer) => {
            const { change, keepsList } = filterMoved(parameter, offer, {
              from: filtered,
              columns,
              parameters,
              saved,
            });
            const { wiring } = offer;
            const merge = `column:${newId()}`;
            setOpen(false);
            dispatch({ type: "filter-column", id: parameter.id, change, wiring, keepsList, merge });
            onChosen({
              parameterId: parameter.id,
              column: offer.column,
              wiring,
              waiting: cards.filter(isLoading).map((card) => card.id),
              merge,
            });
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
