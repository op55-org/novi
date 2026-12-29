import "./floating.css";
import "./input.css";
import "./Combobox.css";
import { Check, ChevronsUpDown, Search } from "lucide-react";
import { Popover as Primitive } from "radix-ui";
import { type ReactNode, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { t } from "../i18n/index.ts";
import { cx } from "./cx.ts";
import { useEscape } from "./escape.ts";
import { useFieldControl, useFieldLabel } from "./Field.tsx";
import { useFloatingContainer } from "./floating.tsx";
import { matches, useListNavigation } from "./listbox.ts";
import { movedOn } from "./returnFocus.ts";
import { Told } from "./Told.tsx";

export interface ComboboxOption {
  value: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  /** Options with the same group are listed together under its name. */
  group?: string;
  /** More words that find it: a table's schema, a column's database name. */
  keywords?: string;
  disabled?: boolean;
}

export interface ComboboxProps {
  value: string | null;
  onValueChange: (value: string) => void;
  options: readonly ComboboxOption[];
  /** Shown while nothing is chosen. */
  placeholder?: string;
  /** Labels the search box: "Search tables". */
  searchLabel?: string;
  /** Shown when the search matches nothing. */
  emptyText?: string | null;
  /** Accept the search itself on Enter. Several names can be entered on separate lines. */
  entry?: {
    multiple: boolean;
    searchRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  };
  /** For lists read only while open. */
  onOpenChange?: (open: boolean) => void;
  /**
   * Told what is typed, for a list the caller searches on the server:
   * `options` are then what it found, and are not narrowed here.
   */
  onSearch?: (text: string) => void;
  /** After the options: what is still to come of them (a part on its way, Show more). */
  more?: ReactNode;
  /** Label for a chosen value outside the current search. */
  currentLabel?: string | undefined;
  /** Group order and the independent boundary of each remote list. */
  groups?: readonly { group: string; end: ReactNode }[];
  disabled?: boolean;
  invalid?: boolean;
  required?: boolean;
  size?: "default" | "compact";
  id?: string;
  className?: string;
  "aria-label"?: string;
  /** Ids of text that describes it, besides what its `Field` gives. */
  "aria-describedby"?: string | undefined;
}

/** Options as they are listed: in groups, keeping the order each group first appears in. */
function grouped(options: readonly ComboboxOption[], ordered: ComboboxProps["groups"] = []) {
  const groups: { group: string | undefined; options: ComboboxOption[]; end?: ReactNode }[] =
    ordered.map((group) => ({ ...group, options: [] }));
  for (const option of options) {
    let entry = groups.find((candidate) => candidate.group === option.group);
    if (!entry) {
      entry = { group: option.group, options: [] };
      groups.push(entry);
    }
    entry.options.push(option);
  }
  return groups.filter((group) => group.options.length || group.end);
}

/**
 * One choice from a list long enough to search: a table, a column, a
 * collection. Typing narrows the list; arrow keys and Enter choose.
 */
export function Combobox({
  value,
  onValueChange,
  options,
  placeholder,
  searchLabel,
  emptyText,
  onSearch,
  onOpenChange,
  entry,
  more,
  currentLabel,
  groups,
  disabled,
  invalid,
  required,
  size = "default",
  id,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": describedBy,
}: ComboboxProps) {
  const field = useFieldControl({ id, "aria-describedby": describedBy, invalid, required });
  // What names the trigger names its popup and list too: its own label, or its field's.
  const fieldLabel = useFieldLabel();
  const naming =
    ariaLabel !== undefined
      ? { "aria-label": ariaLabel }
      : id === undefined && fieldLabel !== undefined
        ? { "aria-labelledby": fieldLabel }
        : { "aria-label": searchLabel };
  const listId = useId();
  const [open, setExpanded] = useState(false);
  const setOpen = (next: boolean) => {
    setExpanded(next);
    onOpenChange?.(next);
  };
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const input = entry?.searchRef ?? searchInput;
  const SearchField = entry?.multiple ? "textarea" : "input";
  const selected = options.find((option) => option.value === value) ?? null;

  const visible = useMemo(() => {
    const found =
      search.trim() && onSearch === undefined
        ? options.filter((option) =>
            matches(
              `${option.label} ${option.description ?? ""} ${option.keywords ?? ""} ${option.group ?? ""}`,
              search,
            ),
          )
        : options;
    // Listed in the order shown, so arrow keys follow the groups.
    return grouped(found, groups).flatMap((group) => group.options);
  }, [options, search, onSearch, groups]);

  const choose = (name: string) => {
    onValueChange(name);
    setOpen(false);
    searchFor("");
  };

  const optionId = (index: number) => `${listId}-option-${index}`;
  const nav = useListNavigation({
    items: entry && !open ? [] : visible,
    autoActivate: !entry,
    itemKey: (option) => option.value,
    search,
    isDisabled: (option) => option.disabled === true,
    onChoose: (option) => choose(option.value),
    optionId,
  });

  const searchFor = (text: string) => {
    setSearch(text);
    onSearch?.(text);
  };
  const change = (next: boolean) => {
    setOpen(next);
    if (!next) searchFor("");
  };
  const content = useEscape(() => change(false));
  const openWith = (text: string) => {
    searchFor(text);
    setOpen(true);
  };

  // Start on the chosen option when the list opens, and only then.
  useEffect(() => {
    if (!open) return;
    const index = visible.findIndex((option) => option.value === value);
    if (index !== -1 && search === "") nav.show(index);
  }, [open]);

  let index = -1;
  const container = useFloatingContainer(open);
  return (
    <Primitive.Root open={open} onOpenChange={change}>
      {/*
        A select-only combobox (WAI-ARIA APG), as the app's select is: named by
        its label, its value the chosen option's label or the placeholder (its
        text), expanded while its popup, a dialog with a search and a list, is
        open; Radix gives `aria-expanded`, `aria-haspopup="dialog"`, and
        `aria-controls` while open.
      */}
      <Primitive.Trigger
        id={field.id}
        role="combobox"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-describedby={field["aria-describedby"]}
        aria-invalid={field["aria-invalid"]}
        aria-required={field.required}
        className={cx("ui-input", "ui-input--trigger", className)}
        data-size={size}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            openWith("");
          } else if (
            event.key.length === 1 &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            event.key !== " "
          ) {
            event.preventDefault();
            openWith(event.key);
          }
        }}
      >
        {selected || currentLabel ? (
          <span className="ui-combobox__value">
            {selected?.icon}
            <span>{currentLabel ?? selected?.label}</span>
          </span>
        ) : (
          <span className="ui-input__placeholder">{placeholder ?? t("Choose…")}</span>
        )}
        <ChevronsUpDown aria-hidden />
      </Primitive.Trigger>
      <Primitive.Portal container={container}>
        <Primitive.Content
          ref={content}
          // Named as its trigger is, so assistive technology says what is being chosen.
          {...naming}
          className="ui-floating ui-combobox__content"
          data-padding="none"
          data-entry={entry ? "" : undefined}
          align="start"
          sideOffset={4}
          collisionPadding={8}
          style={{ padding: 0 }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            input.current?.focus();
          }}
          // The search may already have reopened by the time focus is returned.
          onCloseAutoFocus={(event) => {
            if (movedOn()) event.preventDefault();
          }}
        >
          <div className="ui-combobox__search ui-list-search">
            <Search aria-hidden />
            <SearchField
              ref={(element: HTMLInputElement | HTMLTextAreaElement | null) => {
                input.current = element;
              }}
              rows={entry?.multiple ? 1 : undefined}
              role="combobox"
              aria-label={searchLabel ?? t("Search")}
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={visible[nav.active] ? optionId(nav.active) : undefined}
              placeholder={searchLabel ?? t("Search")}
              value={search}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => searchFor(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (entry && event.key === "Enter") {
                  if (entry.multiple && event.shiftKey) return;
                  if (nav.active < 0) {
                    event.preventDefault();
                    if (search !== "") choose(search);
                    return;
                  }
                }
                nav.onKeyDown(event);
              }}
            />
          </div>
          {visible.length === 0 &&
          emptyText !== null &&
          !more &&
          !groups?.some((group) => group.end) ? (
            <Told className="ui-listbox__empty">
              {emptyText ?? t("Nothing matches “{search}”.", { search })}
            </Told>
          ) : null}
          <div
            className="ui-listbox"
            role="listbox"
            id={listId}
            {...naming}
            hidden={visible.length === 0 && !more && !groups?.some((group) => group.end)}
          >
            {grouped(visible, groups).map((group, groupIndex) => {
              const items = group.options.map((option) => {
                index += 1;
                const at = index;
                return (
                  // biome-ignore lint/a11y: an option the search field drives through aria-activedescendant; focus stays in the field, which handles the keys.
                  <div
                    key={option.value}
                    id={optionId(at)}
                    role="option"
                    className="ui-item"
                    aria-selected={option.value === value}
                    aria-disabled={option.disabled || undefined}
                    data-active={at === nav.active ? "true" : undefined}
                    onMouseMove={() => {
                      if (nav.active !== at && !option.disabled) nav.setActive(at);
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      if (!option.disabled) choose(option.value);
                    }}
                  >
                    {option.icon}
                    <span className="ui-item__label">
                      {option.label}
                      {option.description ? (
                        <span className="ui-item__description">{option.description}</span>
                      ) : null}
                    </span>
                    {option.value === value ? (
                      <span className="ui-item__check">
                        <Check size={16} aria-hidden />
                      </span>
                    ) : null}
                  </div>
                );
              });
              if (group.group === undefined) return <div key="">{items}</div>;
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
                  {group.end}
                </div>
              );
            })}
            {more}
          </div>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
