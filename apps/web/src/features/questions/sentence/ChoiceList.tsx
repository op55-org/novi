import { Check, Search } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { t } from "../../../i18n/index.ts";
import { cx, matches, useListNavigation } from "../../../ui/index.ts";

/** One choice in a part's popover: a column, a summary, a table, a unit of time. */
export interface Choice {
  id: string;
  label: string;
  description?: string | undefined;
  icon?: ReactNode;
  /** Choices with the same group are listed together under its name, in the order groups first appear. */
  group?: string | undefined;
  /** More words that find it: a column's database name. */
  keywords?: string | undefined;
  /** Shown at the end of the row: a hint that choosing it leads further ("Month ›"). */
  end?: ReactNode;
  /** The part's current choice: marked, and where the list starts. */
  selected?: boolean | undefined;
}

/** A group of choices, in the order the list shows them, and what ends it. */
export interface ChoiceGroup {
  group: string | undefined;
  /**
   * After its choices: placeholders while more of it is on its way, and the
   * place that asks for them. Hidden from assistive technology, which hears
   * the list's state from its footer. A group with an end is shown even
   * while none of its choices are.
   */
  end?: ReactNode;
}

export interface ChoiceListProps {
  choices: readonly Choice[];
  /**
   * The groups in their order, for a list whose groups grow apart (each
   * source's tables, read a part at a time). Groups not named follow, in
   * the order their choices first appear.
   */
  groups?: readonly ChoiceGroup[] | undefined;
  /** A choice is being made: the list says it is busy. */
  busy?: boolean | undefined;
  onChoose: (choice: Choice) => void;
  /** Names the list for assistive technology: "Columns". */
  label: string;
  /** The search field's label and placeholder: "Search columns". */
  searchLabel: string;
  /** Shown when nothing matches the search. */
  emptyText?: string;
  /** The choice the list starts on, by id; the selected one or the first by default. */
  initialId?: string | undefined;
  /** Told what is typed in the search field, for a list that asks the server for more. */
  onSearch?: ((search: string) => void) | undefined;
  /** What follows the choices: the state of a part of them still on its way. */
  footer?: ReactNode;
  /**
   * The end of the choices, scrolled with them, for a list read in parts:
   * a `LoadMore`, which asks for the next part as it comes into view.
   */
  more?: ReactNode;
  className?: string | undefined;
}

/**
 * A searchable list in a popover. Focus stays in the search field: typing
 * narrows the list, arrow keys move through it, Enter chooses. Escape is
 * the popover's: it closes and returns focus to the phrase.
 */
export function ChoiceList({
  choices,
  groups: ordered,
  busy = false,
  onChoose,
  label,
  searchLabel,
  emptyText,
  initialId,
  onSearch,
  footer,
  more,
  className,
}: ChoiceListProps) {
  const listId = useId();
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);

  const visible = useMemo(() => {
    const found = search.trim()
      ? choices.filter((choice) =>
          matches(
            `${choice.label} ${choice.description ?? ""} ${choice.keywords ?? ""} ${choice.group ?? ""}`,
            search,
          ),
        )
      : choices;
    return grouped(found, ordered).flatMap((group) => group.choices);
  }, [choices, search, ordered]);

  const optionId = (index: number) => `${listId}-${index}`;
  const nav = useListNavigation({ items: visible, onChoose, optionId });

  // Choices that arrive (a part read in) never move the person's place: the active choice stays
  // the same choice, and the choice they were looking at stays where it was on screen. A new
  // search starts the list afresh.
  const scroller = useRef<HTMLDivElement>(null);
  const shown = useRef({ visible, search, activeId: visible[nav.active]?.id });
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const remember = () => {
    const box = scroller.current;
    if (!box) return;
    const edge = box.getBoundingClientRect();
    const options = [...box.querySelectorAll<HTMLElement>("[data-choice-id]")];
    const inView = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > edge.top && rect.top < edge.bottom;
    };
    const active = options.find((element) => element.dataset.active === "true");
    const held = active && inView(active) ? active : options.find(inView);
    anchor.current = held?.dataset.choiceId
      ? { id: held.dataset.choiceId, top: held.getBoundingClientRect().top - edge.top }
      : null;
  };
  useLayoutEffect(() => {
    const before = shown.current;
    let activeId = visible[nav.active]?.id;
    let moving = false;
    if (before.visible !== visible && before.search === search) {
      const box = scroller.current;
      const held = anchor.current;
      const element = held
        ? [...(box?.querySelectorAll<HTMLElement>("[data-choice-id]") ?? [])].find(
            (option) => option.dataset.choiceId === held.id,
          )
        : undefined;
      if (box && held && element) {
        const moved = element.getBoundingClientRect().top - box.getBoundingClientRect().top;
        box.scrollTop += moved - held.top;
      }
      const index =
        before.activeId === undefined ? -1 : visible.findIndex((c) => c.id === before.activeId);
      if (index >= 0) {
        activeId = before.activeId;
        // Drawn again at once, before anything is painted.
        moving = index !== nav.active;
        if (moving) nav.setActive(index);
      }
    }
    shown.current = { visible, search, activeId };
    // Once the active choice is drawn where it now is, the place is remembered from there.
    if (!moving) remember();
  });

  // Start on the given or selected choice, once.
  const startId = initialId ?? choices.find((choice) => choice.selected)?.id;
  useEffect(() => {
    const index = visible.findIndex((choice) => choice.id === startId);
    if (index > 0) nav.show(index);
    input.current?.focus();
  }, []);

  let index = -1;
  return (
    <div className={cx("question-choices", className)}>
      <div className="question-choices__search">
        <Search aria-hidden />
        <input
          ref={input}
          role="combobox"
          aria-label={searchLabel}
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={visible.length > 0 ? optionId(nav.active) : undefined}
          placeholder={searchLabel}
          value={search}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setSearch(event.target.value);
            onSearch?.(event.target.value);
          }}
          onKeyDown={nav.onKeyDown}
        />
      </div>
      {visible.length === 0 && footer === undefined && more === undefined ? (
        <p className="ui-listbox__empty" role="status">
          {emptyText ?? t("Nothing matches “{search}”.", { search })}
        </p>
      ) : null}
      <div className="question-choices__list" ref={scroller} onScroll={remember}>
        <div
          className="ui-listbox"
          role="listbox"
          id={listId}
          aria-label={label}
          aria-busy={busy || undefined}
          hidden={visible.length === 0 && !ordered?.some((group) => group.end)}
        >
          {grouped(visible, ordered).map((group, groupIndex) => {
            const items = group.choices.map((choice) => {
              index += 1;
              const at = index;
              return (
                // biome-ignore lint/a11y: an option the search field drives through aria-activedescendant; focus stays in the field, which handles the keys.
                <div
                  key={choice.id}
                  id={optionId(at)}
                  data-choice-id={choice.id}
                  role="option"
                  className="ui-item"
                  aria-selected={choice.selected === true}
                  data-active={at === nav.active ? "true" : undefined}
                  onMouseMove={() => {
                    if (nav.active !== at) nav.setActive(at);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onChoose(choice)}
                >
                  {choice.icon}
                  <span className="ui-item__label">
                    {choice.label}
                    {choice.description ? (
                      <span className="ui-item__description">{choice.description}</span>
                    ) : null}
                  </span>
                  {choice.end ? <span className="ui-item__end">{choice.end}</span> : null}
                  {choice.selected ? (
                    <span className="ui-item__check">
                      <Check size={16} aria-hidden />
                    </span>
                  ) : null}
                </div>
              );
            });
            const end = group.end ?? null;
            if (group.group === undefined) {
              return (
                <div key="">
                  {items}
                  {end}
                </div>
              );
            }
            const labelId = `${listId}-group-${groupIndex}`;
            return (
              // biome-ignore lint/a11y/useSemanticElements: a group of options in a listbox, not of form controls.
              <div
                key={group.group}
                role="group"
                aria-labelledby={labelId}
                className="ui-listbox__group"
              >
                <div id={labelId} className="ui-listbox__group-label" role="presentation">
                  {group.group}
                </div>
                {items}
                {end}
              </div>
            );
          })}
        </div>
        {more}
      </div>
      {footer}
    </div>
  );
}

/**
 * Choices by group: the groups `ordered` names first, in its order (those
 * with an end even without choices), then the others as they first appear.
 */
function grouped(
  choices: readonly Choice[],
  ordered: readonly ChoiceGroup[] = [],
): { group: string | undefined; choices: Choice[]; end?: ReactNode }[] {
  const groups: { group: string | undefined; choices: Choice[]; end?: ReactNode }[] = ordered.map(
    (group) => ({ group: group.group, choices: [], end: group.end }),
  );
  for (const choice of choices) {
    let entry = groups.find((candidate) => candidate.group === choice.group);
    if (!entry) {
      entry = { group: choice.group, choices: [] };
      groups.push(entry);
    }
    entry.choices.push(choice);
  }
  return groups.filter((group) => group.choices.length > 0 || Boolean(group.end));
}
