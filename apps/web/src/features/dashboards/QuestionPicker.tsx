import { type Item, searchRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { ChartColumnBig, Search } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { apiQuery, useListParts } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Dialog, ErrorState, LoadMore, SkeletonText, useListNavigation } from "../../ui/index.ts";
import { VisualizationIcon } from "../visualization/icons.tsx";
import { useVisualizationRegistry } from "../visualization/index.ts";

/**
 * Choosing a saved question for a card: the ones opened recently first,
 * then the rest the person may see, the most recently changed first, each
 * with the icon of how it is drawn. Typing searches by name, arrow keys
 * move through the list, Enter chooses.
 */
export function QuestionPicker({
  open,
  onOpenChange,
  title,
  onChoose,
  exclude,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  onChoose: (item: Item) => void;
  /** A question not to offer: the one a card shows already. */
  exclude?: string | undefined;
}) {
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const listId = useId();
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(text.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [text]);
  useEffect(() => {
    if (!open) {
      setText("");
      setSearch("");
    }
  }, [open]);

  const recents = useQuery({ ...apiQuery(searchRoutes.recents), enabled: open && search === "" });
  const found = useListParts(
    searchRoutes.search,
    { query: { ...(search === "" ? {} : { q: search }), type: "question", limit: 50 } },
    (answer) => answer.items,
    { enabled: open },
  );
  const pending = found.isPending || (search === "" && recents.isPending);
  const items = useMemo(() => {
    const offered = (item: Item) =>
      item.type === "question" && !item.archived && item.id !== exclude;
    const listed = found.items.filter(offered);
    if (search !== "") return listed;
    // A person's recent questions lead; a list that could not be read is left out.
    const first = (recents.data?.items ?? []).filter(offered);
    const seen = new Set(first.map((item) => item.id));
    return [...first, ...listed.filter((item) => !seen.has(item.id))];
  }, [found.items, recents.data, search, exclude]);
  // The list scrolls only when the keyboard moves the choice: a part arriving leaves it be.
  const nav = useListNavigation({ items, onChoose, optionId: (index) => `${listId}-${index}` });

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
          >
            {items.map((item, index) => (
              <PickerRow
                key={item.id}
                id={`${listId}-${index}`}
                item={item}
                active={index === nav.active}
                onChoose={() => onChoose(item)}
              />
            ))}
            <LoadMore
              hasMore={found.hasMore}
              onMore={found.loadMore}
              loading={found.loadingMore}
              failed={found.moreFailed}
            />
            {found.error && found.items.length === 0 ? (
              <ErrorState
                size="small"
                title={t("Novi could not load the questions")}
                error={found.error}
                onRetry={found.refetch}
              />
            ) : items.length === 0 && !found.hasMore ? (
              <p className="dash-picker__none">
                {search === ""
                  ? t("No saved questions yet.")
                  : t("No questions match “{search}”.", { search })}
              </p>
            ) : null}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function PickerRow({
  id,
  item,
  active,
  onChoose,
}: {
  id: string;
  item: Item;
  active: boolean;
  onChoose: () => void;
}) {
  const registry = useVisualizationRegistry();
  const definition =
    item.display && item.display !== "auto" ? registry.get(item.display) : undefined;
  return (
    // biome-ignore lint/a11y: an option the search field drives through aria-activedescendant.
    <div
      id={id}
      role="option"
      aria-selected={active}
      className="ui-item dash-picker__row"
      data-active={active ? "true" : undefined}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onChoose}
    >
      <span className="dash-picker__icon" aria-hidden>
        {definition ? <VisualizationIcon icon={definition.icon} /> : <ChartColumnBig />}
      </span>
      <span className="ui-item__label">{item.name}</span>
      {definition ? <span className="ui-item__end">{definition.name}</span> : null}
    </div>
  );
}
