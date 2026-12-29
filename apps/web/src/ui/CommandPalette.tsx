import "./floating.css";
import "./Combobox.css";
import "./Dialog.css";
import "./CommandPalette.css";
import { Search } from "lucide-react";
import { Dialog as Primitive } from "radix-ui";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTyping } from "../api/typing.ts";
import { t } from "../i18n/index.ts";
import { useEscape } from "./escape.ts";
import { useFloatingContainer } from "./floating.tsx";
import { Kbd } from "./Kbd.tsx";
import { matches, useListNavigation } from "./listbox.ts";
import { useReturnFocus } from "./returnFocus.ts";
import { Spinner } from "./Spinner.tsx";
import { errorMessage, ListFailure } from "./States.tsx";
import { Told } from "./Told.tsx";

export interface Command {
  /** Unique among the palette's commands and results. */
  id: string;
  label: string;
  /** The heading it is listed under: "Go to", "Create", "Questions". */
  group?: string;
  description?: string;
  icon?: ReactNode;
  /** More words that find it. */
  keywords?: string;
  /** A shortcut to show at its end. */
  shortcut?: string;
  run: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Always available; filtered by what is typed. */
  commands: readonly Command[];
  /**
   * What finds things for what is typed, in the order their results are
   * listed; pass the same array while it does the same. Each is asked when
   * `useTyping` says, and answers, or fails, on its own. The signal
   * aborts when the text changes again or the palette closes.
   */
  searches?: readonly CommandSearch[];
  placeholder?: string;
}

/** Finds commands for the words typed. */
export type CommandSearch = (text: string, signal: AbortSignal) => Promise<readonly Command[]>;

/** Opens the palette on Ctrl K (⌘K on a Mac), wherever focus is. */
export function useCommandPaletteShortcut(
  setOpen: (update: (open: boolean) => boolean) => void,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);
}

/** Where one search stands for the words in the field. */
type SearchState =
  | { status: "searching" }
  | { status: "done"; results: readonly Command[] }
  | { status: "failed"; error: unknown };

/** How long typing must pause before searching, in milliseconds. */
const SEARCH_PAUSE_MS = 150;

/** No search: the same array each time, which the state and the effect compare. */
const NONE: readonly never[] = [];

/**
 * Search and commands in one box, opened with Ctrl K: go to a page, create
 * something, or find what there is by name.
 */
export function CommandPalette({
  open,
  onOpenChange,
  commands,
  searches = NONE,
  placeholder,
}: CommandPaletteProps) {
  const listId = useId();
  const [text, setText] = useState("");
  // One for each search, in their order; none while there are no words.
  const [found, setFound] = useState<readonly SearchState[]>(NONE);
  // The words the states are for, and what ends their searches.
  const asked = useRef<{ query: string; signal: AbortSignal } | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const returnFocus = useReturnFocus(open);

  const query = text.trim();
  const answered = () => found.every((state) => state.status === "done");
  const ready = useTyping(query, answered, SEARCH_PAUSE_MS);

  useEffect(() => {
    if (!open) setText("");
  }, [open]);

  /** Asks one search for the words, its answer or its failure put in its own place. */
  const ask = (index: number, { query, signal }: { query: string; signal: AbortSignal }) => {
    const put = (state: SearchState) => {
      if (signal.aborted) return;
      setFound((states) => states.map((each, at) => (at === index ? state : each)));
    };
    searches[index]?.(query, signal).then(
      (results) => put({ status: "done", results }),
      (error: unknown) => put({ status: "failed", error }),
    );
  };

  useEffect(() => {
    if (searches.length === 0 || !open || query === "") {
      setFound(NONE);
      return;
    }
    setFound(searches.map((): SearchState => ({ status: "searching" })));
    if (!ready) return;
    const controller = new AbortController();
    const words = { query, signal: controller.signal };
    asked.current = words;
    for (const index of searches.keys()) ask(index, words);
    return () => controller.abort();
  }, [query, ready, searches, open]);

  /** Asks the searches that failed again; the others keep what they found. */
  const retry = () => {
    const words = asked.current;
    if (!words || words.signal.aborted) return;
    setFound((states) =>
      states.map(
        (state): SearchState => (state.status === "failed" ? { status: "searching" } : state),
      ),
    );
    found.forEach((state, index) => {
      if (state.status === "failed") ask(index, words);
    });
  };

  const shown = useMemo(() => {
    const listed = query
      ? commands.filter((command) =>
          matches(`${command.label} ${command.keywords ?? ""} ${command.group ?? ""}`, query),
        )
      : commands;
    const results = found.flatMap((state) => (state.status === "done" ? state.results : []));
    return [...results, ...listed];
  }, [commands, found, query]);

  const run = (command: Command) => {
    onOpenChange(false);
    command.run();
  };
  const optionId = (index: number) => `${listId}-${index}`;
  const nav = useListNavigation({
    items: shown,
    itemKey: (command) => command.id,
    search: text,
    onChoose: run,
    optionId,
  });

  // Groups in the order they first appear; the results come first.
  const groups: { name: string; items: { command: Command; index: number }[] }[] = [];
  shown.forEach((command, index) => {
    const name = command.group ?? "";
    let group = groups.find((candidate) => candidate.name === name);
    if (!group) {
      group = { name, items: [] };
      groups.push(group);
    }
    group.items.push({ command, index });
  });

  const searching = found.some((state) => state.status === "searching");
  const failure = found.find((state) => state.status === "failed");
  const container = useFloatingContainer(open);
  const content = useEscape(() => onOpenChange(false));
  return (
    <Primitive.Root open={open} onOpenChange={onOpenChange}>
      <Primitive.Portal container={container}>
        <Primitive.Overlay className="ui-dialog__overlay" />
        <Primitive.Content
          ref={content}
          className="ui-palette"
          aria-describedby={undefined}
          onCloseAutoFocus={returnFocus}
        >
          <Primitive.Title className="visually-hidden">{t("Search and commands")}</Primitive.Title>
          <div className="ui-palette__search">
            {searching ? <Spinner size={18} /> : <Search aria-hidden />}
            <input
              ref={field}
              role="combobox"
              aria-label={t("Search and commands")}
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={shown.length > 0 ? optionId(nav.active) : undefined}
              placeholder={placeholder ?? t("Search, or type a command")}
              value={text}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={nav.onKeyDown}
            />
          </div>
          <div className="ui-listbox" role="listbox" id={listId} aria-label={t("Results")}>
            {groups.map((group, groupIndex) => (
              // biome-ignore lint/a11y/useSemanticElements: a group of options in a listbox, not of form controls.
              <div
                key={group.name}
                role="group"
                aria-labelledby={group.name ? `${listId}-g${groupIndex}` : undefined}
                className="ui-listbox__group"
              >
                {group.name ? (
                  <div
                    id={`${listId}-g${groupIndex}`}
                    className="ui-listbox__group-label"
                    role="presentation"
                  >
                    {group.name}
                  </div>
                ) : null}
                {group.items.map(({ command, index }) => (
                  // biome-ignore lint/a11y: an option the search field drives through aria-activedescendant; focus stays in the field, which handles the keys.
                  <div
                    key={command.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === nav.active}
                    className="ui-item"
                    data-active={index === nav.active ? "true" : undefined}
                    onMouseMove={() => {
                      if (nav.active !== index) nav.setActive(index);
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => run(command)}
                  >
                    {command.icon}
                    <span className="ui-item__label">
                      {command.label}
                      {command.description ? (
                        <span className="ui-item__description">{command.description}</span>
                      ) : null}
                    </span>
                    {command.shortcut ? (
                      <span className="ui-item__end">{command.shortcut}</span>
                    ) : null}
                  </div>
                ))}
              </div>
            ))}
            <Told className="ui-palette__status">
              {shown.length > 0 || query === ""
                ? undefined
                : searching
                  ? t("Searching…")
                  : failure
                    ? undefined
                    : t("Nothing matches “{search}”.", { search: query })}
            </Told>
          </div>
          {failure ? (
            <ListFailure
              className="ui-palette__status"
              onRetry={() => {
                retry();
                // Retry goes as the search does; the keyboard stays in the field.
                field.current?.focus();
              }}
            >
              {errorMessage(failure.error)}
            </ListFailure>
          ) : null}
          <div className="ui-palette__footer" aria-hidden>
            <span>
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              {t("to move")}
            </span>
            <span>
              <Kbd>Enter</Kbd>
              {t("to open")}
            </span>
            <span>
              <Kbd>Esc</Kbd>
              {t("to close")}
            </span>
          </div>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
