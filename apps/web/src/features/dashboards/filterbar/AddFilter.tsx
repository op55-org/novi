import "./columns.css";
import { newId } from "@novi/core";
import { Plus } from "lucide-react";
import { useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, movedOn, Popover, PopoverContent, PopoverTrigger } from "../../../ui/index.ts";
import type { DashboardDraft, QuestionCard } from "../document.ts";
import type { EditorAction } from "../editor.ts";
import type { CardQuestions } from "../questions.ts";
import { ColumnList } from "./ColumnList.tsx";
import { isLoading, newFilter } from "./columns.ts";
import { type ColumnChosen, useFilterCards } from "./useFilterCards.ts";

export interface AddFilterProps {
  /** The question cards, in reading order. */
  cards: readonly QuestionCard[];
  questions: CardQuestions;
  parameters: DashboardDraft["parameters"];
  dispatch: (action: EditorAction) => void;
  /** Told of the choice, for the cards whose questions come later (`useLateWires`). */
  onChosen: (chosen: ColumnChosen) => void;
  /** Opens the new filter's settings. */
  onAdded: (id: string) => void;
}

/** "Add a filter": the dashboard's columns, one of which makes the filter, named and wired at once. */
export function AddFilter(props: AddFilterProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button ref={button} size="compact" variant="quiet" icon={<Plus aria-hidden />}>
          {t("Add a filter")}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="dash-columns__popover"
        aria-label={t("Add a filter")}
        onCloseAutoFocus={(event) => {
          // The new filter's settings have it.
          if (movedOn()) event.preventDefault();
        }}
      >
        <NewFilter
          {...props}
          onAdded={(id) => {
            // Where focus goes back to when the settings close.
            button.current?.focus();
            setOpen(false);
            props.onAdded(id);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function NewFilter({ cards, questions, parameters, dispatch, onChosen, onAdded }: AddFilterProps) {
  const read = useFilterCards(cards, questions);
  return (
    <ColumnList
      {...read}
      onRetry={() => questions.retry()}
      onChoose={(offer) => {
        const parameter = newFilter(offer, newId(), parameters);
        const { column, wiring } = offer;
        const merge = `column:${newId()}`;
        dispatch({ type: "add-parameter", parameter, wiring, merge });
        onChosen({
          parameterId: parameter.id,
          column,
          wiring,
          waiting: read.cards.filter(isLoading).map((card) => card.id),
          merge,
        });
        onAdded(parameter.id);
      }}
    />
  );
}
