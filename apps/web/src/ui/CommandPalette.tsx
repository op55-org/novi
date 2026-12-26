import "./floating.css";
import "./Combobox.css";
import "./Dialog.css";
import "./CommandPalette.css";
import { Search } from "lucide-react";
import { Dialog as Primitive } from "radix-ui";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { t } from "../i18n/index.ts";
import { useEscape } from "./escape.ts";
import { useFloatingContainer } from "./floating.tsx";
import { Kbd } from "./Kbd.tsx";
import { matches, useListNavigation } from "./listbox.ts";
import { useReturnFocus } from "./returnFocus.ts";
import { Spinner } from "./Spinner.tsx";
import { errorMessage, ListFailure } from "./States.tsx";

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
   * Finds content for what is typed. Called after a short pause in typing;
   * the signal aborts when the text changes again or the palette closes.
   */
  search?: (text: string, signal: AbortSignal) => Promise<readonly Command[]>;
  placeholder?: string;
}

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

type SearchState =
  | { status: "idle" }
  | { status: "searching" }
  | { status: "done"; results: readonly Command[] }
  | { status: "failed"; error: unknown };

/** How long typing must pause before searching, in milliseconds. */
const SEARCH_PAUSE_MS = 150;

/**
 * Search and commands in one box, opened with Ctrl K: go to a page, create
 * something, or find a question, dashboard, or collection by name.
 */
export function CommandPalette({
  open,
  onOpenChange,
  commands,
  search,
  placeholder,
}: CommandPaletteProps) {
  const listId = useId();
  const [text, setText] = useState("");
  const [found, setFound] = useState<SearchState>({ status: "idle" });
  // Raised by Retry: the same words searched again.
  const [attempt, setAttempt] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const returnFocus = useReturnFocus(open);

  useEffect(() => {
    if (!open) {
      setText("");
      setFound({ status: "idle" });
    }
  }, [open]);

  useEffect(() => {
    const query = text.trim();
    if (!search || !open || query === "") {
      setFound({ status: "idle" });
      return;
    }
    const controller = new AbortController();
    setFound({ status: "searching" });
    const timer = window.setTimeout(() => {
      search(query, controller.signal).then(
        (results) => {
          if (!controller.signal.aborted) setFound({ status: "done", results });
        },
        (error: unknown) => {
          if (!controller.signal.aborted) setFound({ status: "failed", error });
        },
      );
    }, SEARCH_PAUSE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [text, search, open, attempt]);

  const shown = useMemo(() => {
    const query = text.trim();
    const listed = query
      ? commands.filter((command) =>
          matches(`${command.label} ${command.keywords ?? ""} ${command.group ?? ""}`, query),
        )
      : commands;
    const results = found.status === "done" ? found.results : [];
    return [...results, ...listed];
  }, [commands, found, text]);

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
            {found.status === "searching" ? <Spinner size={18} /> : <Search aria-hidden />}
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
            <div role="status" aria-live="polite">
              {found.status === "failed" ? null : (found.status === "done" ||
                  found.status === "idle") &&
                text.trim() !== "" &&
                shown.length === 0 ? (
                <p className="ui-palette__status">
                  {t("Nothing matches “{search}”.", { search: text.trim() })}
                </p>
              ) : found.status === "searching" && shown.length === 0 ? (
                <p className="ui-palette__status">{t("Searching…")}</p>
              ) : null}
            </div>
          </div>
          {found.status === "failed" ? (
            <ListFailure
              className="ui-palette__status"
              onRetry={() => {
                setAttempt((count) => count + 1);
                // Retry goes as the search does; the keyboard stays in the field.
                field.current?.focus();
              }}
            >
              {errorMessage(found.error)}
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
