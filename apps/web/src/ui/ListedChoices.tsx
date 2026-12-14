import {
  FORM_CHOICE_LENGTH,
  type FormChoices,
  type FormList,
  isNoviError,
  type ListedControl,
  type ListedFormat,
  type ListedRow,
  listedRows,
  type NoviError,
} from "@novi/core";
import { markBlanks } from "@novi/query";
import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n/index.ts";
import { Combobox } from "./Combobox.tsx";
import { EntryList } from "./Entries.tsx";
import { Field } from "./Field.tsx";
import { LoadMore, useShownPart } from "./LoadMore.tsx";
import { retryAfterSeconds, tryAgainIn, useWait } from "./rateLimit.ts";
import { ListFailure } from "./States.tsx";
import { TextField } from "./TextField.tsx";

/** Null until the controls this list needs are filled. Typing always works. */
export type AskForChoices = (
  list: FormList,
  search: string,
  signal: AbortSignal,
) => Promise<FormChoices> | null;

interface Props {
  list: FormList;
  rows: ListedRow[];
  format: ListedFormat;
  listLabel: string;
  placeholder?: string;
  ask: AskForChoices | undefined;
  disabled: boolean | undefined;
  onChange: (rows: ListedRow[]) => void;
}

function Limited({ error, retry }: { error: NoviError; retry: () => void }) {
  const wait = useWait(error);
  if (wait === null && retryAfterSeconds(error) !== null)
    return <ListFailure onRetry={retry}>{t("Try loading choices again.")}</ListFailure>;
  return (
    <p role="alert" className="ui-list-failure">
      {wait === null ? error.message : t("Too many requests. {wait}", { wait: tryAgainIn(wait) })}
    </p>
  );
}

/** Select a name or enter one, with the same keyboard and search field for both. */
export function ListedChoices({
  list,
  rows,
  format,
  listLabel,
  ask,
  disabled,
  onChange,
  placeholder,
}: Props) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [retry, setRetry] = useState(0);
  const searchRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const request = useMemo(
    () =>
      open && !disabled && ask && search.length <= FORM_CHOICE_LENGTH && !/[\r\n]/.test(search)
        ? { ask, list, search, retry }
        : null,
    [ask, list, open, disabled, search, retry],
  );
  const [answer, setAnswer] = useState<{
    request: NonNullable<typeof request>;
    page: FormChoices | null;
    refusal?: NoviError;
  }>();
  // Changing the search cannot resolve a conflict or lift the server's limit.
  const refusal =
    open && answer?.request.ask === ask && answer?.request.list === list
      ? answer.refusal
      : undefined;
  useEffect(() => {
    if (refusal) return;
    if (!request) {
      setAnswer(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(
      async () => {
        try {
          const page = await request.ask(request.list, request.search, signal);
          if (!signal.aborted) setAnswer({ request, page: page ?? { choices: [], more: 0 } });
        } catch (error) {
          if (signal.aborted) return;
          const refusal =
            isNoviError(error) && (error.code === "conflict" || error.code === "rate-limited")
              ? error
              : undefined;
          setAnswer({ request, page: null, refusal });
        }
      },
      request.search === "" ? 0 : 250,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, refusal]);
  const retryList = () => {
    searchRef.current?.focus();
    setAnswer(undefined);
    setRetry((n) => n + 1);
  };
  // A render can precede the old effect's cleanup. Never show its options under the new search.
  const page = answer?.request === request ? answer.page : undefined;
  const names = useMemo(() => rows.map((row) => row.name), [rows]);
  const available = useMemo(
    () => listedRows(format, page?.choices ?? [], names).map((row) => row.name),
    [page, names, format],
  );
  const { shown, hasMore, more } = useShownPart(available);
  const options = shown.map((value) => ({ value, label: markBlanks(value) }));
  const typed = listedRows(format, search, names);
  const duplicate = typed.length === 0 && listedRows(format, search).length > 0;
  if (typed.length && !shown.includes(search)) {
    const name = markBlanks(search);
    options.push({
      value: search,
      label:
        typed.length > 1
          ? t("Add {count} names", { count: typed.length })
          : t("Use “{name}”", { name }),
    });
  }
  return (
    <div className="ui-entries">
      <EntryList
        entries={names.map((text) => ({ key: text, text }))}
        listLabel={listLabel}
        removeLabel={(name) => t("Remove {name}", { name })}
        disabled={disabled}
        onRemove={(key) => onChange(rows.filter((row) => row.name !== key))}
      />
      <Combobox
        value={null}
        entry={{ multiple: format.multiple, searchRef }}
        onValueChange={(text) => {
          const added = text === search ? typed : listedRows(format, text, names);
          if (added.length) onChange(format.multiple ? [...rows, ...added] : added);
        }}
        options={options}
        onOpenChange={setOpen}
        onSearch={setSearch}
        searchLabel={t("Search or type a name")}
        emptyText={request && !page ? t("Loading…") : t("Type a name")}
        placeholder={
          names.length === 0
            ? (placeholder ?? t("Choose or type a name"))
            : format.multiple
              ? t("Add another")
              : t("Change")
        }
        disabled={disabled}
        more={
          refusal?.code === "conflict" ? (
            <p role="alert" className="ui-list-failure">
              {refusal.message}
            </p>
          ) : refusal ? (
            <Limited error={refusal} retry={retryList} />
          ) : page === null ? (
            <ListFailure onRetry={retryList}>{t("Could not load choices.")}</ListFailure>
          ) : hasMore ? (
            <LoadMore hasMore onMore={more} />
          ) : page && page.more !== 0 ? (
            <p className="ui-listbox__empty" role="status">
              {page.more === null
                ? t("More choices available")
                : t("{count} more", { count: page.more })}
            </p>
          ) : duplicate ? (
            <p role="status" className="ui-listbox__empty">
              {t("Already chosen")}
            </p>
          ) : null
        }
      />
    </div>
  );
}

/** The setting stores rows on lines. A row and its own detail always move together. */
export function ListedSetting({
  control,
  value,
  ask,
  disabled,
  onChange,
}: {
  control: ListedControl;
  value: string;
  ask: AskForChoices | undefined;
  disabled: boolean | undefined;
  onChange: (value: string) => void;
}) {
  const rows = useMemo(() => listedRows(control, value), [control, value]);
  const write = (items: ListedRow[]) =>
    onChange(
      items
        .map((row) => (control.detailLabel ? `${row.name}: ${row.detail}` : row.name))
        .join("\n"),
    );
  return (
    <>
      <ListedChoices
        list={control}
        listLabel={control.label}
        rows={rows}
        format={control}
        ask={ask}
        disabled={disabled}
        onChange={write}
      />
      {control.detailLabel
        ? rows.map((row) => (
            <Field
              key={row.name}
              className="ui-entry-detail"
              label={`${control.detailLabel} · ${row.name}`}
            >
              <TextField
                value={row.detail}
                disabled={disabled}
                onChange={(event) =>
                  write(
                    rows.map((item) =>
                      item === row ? { ...item, detail: event.target.value } : item,
                    ),
                  )
                }
              />
            </Field>
          ))
        : null}
    </>
  );
}
