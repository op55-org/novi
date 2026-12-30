import { type Item, searchRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { ChartColumnBig, Check, Search } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { apiQuery, useListParts, useMe } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogFooter,
  ErrorState,
  LoadMore,
  SkeletonText,
  useListNavigation,
} from "../../ui/index.ts";
import { lineUnder } from "../collections/items.tsx";
import { VisualizationIcon } from "../visualization/icons.tsx";
import { useVisualizationRegistry } from "../visualization/index.ts";

/**
 * What choosing does: `one` takes the question clicked or entered at once
 * (replacing a card's question); `several` checks and unchecks questions,
 * then adds the ones checked, in the order they were checked.
 */
export type QuestionChoice =
  | { one: (item: Item) => void }
  | { several: (items: readonly Item[]) => void };

/**
 * Choosing saved questions for cards: the ones opened recently first,
 * then the rest the person may see, the most recently changed first, each
 * with the icon of how it is drawn and where it is. Typing searches by name, arrow keys
 * move through the list, Enter chooses one, or checks one when several
 * are taken. What is checked stays checked across searches.
 */
export function QuestionPicker({
  open,
  onOpenChange,
  title,
  choice,
  exclude,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  choice: QuestionChoice;
  /** A question not to offer: the one a card shows already. */
  exclude?: string | undefined;
}) {
  const [text, setText] = useState("");
  const search = text.trim();
  const listId = useId();
  // Checked, in the order checked.
  const [checked, setChecked] = useState<readonly Item[]>([]);
  useEffect(() => {
    if (!open) {
      setText("");

      setChecked([]);
    }
  }, [open]);
  const several = "several" in choice;
  const isChecked = (item: Item) => checked.some((each) => each.id === item.id);
  const toggle = (item: Item) =>
    setChecked((current) =>
      current.some((each) => each.id === item.id)
        ? current.filter((each) => each.id !== item.id)
        : [...current, item],
    );
  const choose = (item: Item) => ("one" in choice ? choice.one(item) : toggle(item));

  const recents = useQuery({
    ...apiQuery(searchRoutes.recents, { query: { type: "question" } }),
    enabled: open && search === "",
  });
  const found = useListParts(
    searchRoutes.search,
    { query: { type: "question", limit: 50 } },
    (answer) => answer.items,
    { enabled: open, search },
  );
  const pending = found.isPending || (search === "" && recents.isPending);
  const items = useMemo(() => {
    const offered = (item: Item) => !item.archived && item.id !== exclude;
    const listed = found.items.filter(offered);
    if (search !== "" || found.isPending) return listed;
    // A person's recent questions lead; a list that could not be read is left out.
    const first = (recents.data?.items ?? []).filter(offered);
    const seen = new Set(first.map((item) => item.id));
    return [...first, ...listed.filter((item) => !seen.has(item.id))];
  }, [found.items, found.isPending, recents.data, search, exclude]);
  // The list scrolls only when the keyboard moves the choice: a part arriving leaves it be.
  const nav = useListNavigation({
    items,
    itemKey: (item) => item.id,
    search,
    onChoose: choose,
    optionId: (index) => `${listId}-${index}`,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title} size="medium">
      <div className="dash-picker">
        <div className="filter-values__search dash-picker__search">
          <Search aria-hidden />
          <input
            role="combobox"
            aria-label={t("Search questions")}
            placeholder={t("Search questions")}
            aria-controls={listId}
            aria-expanded
            aria-activedescendant={items.length > 0 ? `${listId}-${nav.active}` : undefined}
            value={text}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setText(event.target.value);
              nav.setActive(0);
            }}
            onKeyDown={nav.onKeyDown}
          />
        </div>
        {pending ? (
          <SkeletonText lines={5} />
        ) : (
          <div
            className="ui-listbox dash-picker__list"
            role="listbox"
            id={listId}
            aria-label={search === "" ? t("Questions") : t("Questions found")}
            aria-multiselectable={several ? true : undefined}
          >
            {items.map((item, index) => (
              <PickerRow
                key={item.id}
                id={`${listId}-${index}`}
                item={item}
                words={search}
                active={index === nav.active}
                checked={several ? isChecked(item) : undefined}
                onChoose={() => {
                  nav.setActive(index);
                  choose(item);
                }}
              />
            ))}
            <LoadMore boundary={found.boundary} />
            {found.firstError && found.items.length === 0 ? (
              <ErrorState
                size="small"
                title={t("Novi could not load the questions")}
                error={found.firstError}
                onRetry={found.refetch}
              />
            ) : items.length === 0 && !found.boundary ? (
              <p className="dash-picker__none">
                {search === ""
                  ? t("No saved questions yet.")
                  : t("No questions match “{search}”.", { search })}
              </p>
            ) : null}
          </div>
        )}
      </div>
      {"several" in choice ? (
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{t("Cancel")}</Button>
          <Button
            variant="primary"
            disabled={checked.length === 0}
            onClick={() => choice.several(checked)}
          >
            {checked.length === 0 ? t("Add") : t("Add {count}", { count: checked.length })}
          </Button>
        </DialogFooter>
      ) : null}
    </Dialog>
  );
}

/**
 * One question offered. `checked` is given when several are taken: the
 * option is selected when checked, and shows a checkbox; otherwise it is
 * selected while active.
 */
function PickerRow({
  id,
  item,
  words,
  active,
  checked,
  onChoose,
}: {
  id: string;
  item: Item;
  /** What was looked for, so that a description it was found by is shown. */
  words: string;
  active: boolean;
  checked: boolean | undefined;
  onChoose: () => void;
}) {
  const me = useMe();
  const registry = useVisualizationRegistry();
  const definition =
    item.display && item.display !== "auto" ? registry.get(item.display) : undefined;
  return (
    // biome-ignore lint/a11y: an option the search field drives through aria-activedescendant.
    <div
      id={id}
      role="option"
      aria-selected={checked ?? active}
      className="ui-item dash-picker__row"
      data-active={active ? "true" : undefined}
      data-checked={checked ? "" : undefined}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onChoose}
    >
      {checked === undefined ? null : (
        <span className="ui-checkbox__box dash-picker__check" aria-hidden>
          <Check className="ui-checkbox__check" />
        </span>
      )}
      <span className="dash-picker__icon" aria-hidden>
        {definition ? <VisualizationIcon icon={definition.icon} /> : <ChartColumnBig />}
      </span>
      <span className="ui-item__label">
        {item.name}
        <span className="ui-item__description">{lineUnder(item, me, words)}</span>
      </span>
      {definition ? <span className="ui-item__end">{definition.name}</span> : null}
    </div>
  );
}
