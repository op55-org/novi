import {
  FORM_CHOICE_LENGTH,
  type FormChoices,
  type FormList,
  type ListedControl,
} from "@novi/core";
import { markBlanks } from "@novi/query";
import { useEffect, useMemo, useState } from "react";
import { t } from "../i18n/index.ts";
import { Combobox } from "./Combobox.tsx";
import { EntryList } from "./Entries.tsx";
import { Field } from "./Field.tsx";
import { LoadMore, useShownPart } from "./LoadMore.tsx";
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
  names: string[];
  multiple: boolean;
  listLabel: string;
  placeholder?: string;
  ask: AskForChoices | undefined;
  disabled: boolean | undefined;
  onChange: (names: string[]) => void;
}

/** Select a name or enter one, with the same keyboard and search field for both. */
export function ListedChoices({
  list,
  names,
  multiple,
  listLabel,
  ask,
  disabled,
  onChange,
  placeholder,
}: Props) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [retry, setRetry] = useState(0);
  const request = useMemo(
    () =>
      open && !disabled && ask && search.length <= FORM_CHOICE_LENGTH
        ? { ask, list, search, retry }
        : null,
    [ask, list, open, disabled, search, retry],
  );
  const [answer, setAnswer] = useState<{ request: typeof request; page: FormChoices | null }>();
  useEffect(() => {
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
        } catch {
          if (!signal.aborted) setAnswer({ request, page: null });
        }
      },
      request.search === "" ? 0 : 250,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request]);
  // A render can precede the old effect's cleanup. Never show its options under the new search.
  const page = answer?.request === request ? answer.page : undefined;
  const available = useMemo(
    () => page?.choices.filter((name) => !names.includes(name)) ?? [],
    [page, names],
  );
  const { shown, hasMore, more } = useShownPart(available);
  // Enter must keep the typed value when a reply arrives with a partial match first.
  const options = shown
    .filter((name) => name !== search)
    .map((value) => ({ value, label: markBlanks(value) }));
  if (search !== "" && !names.includes(search)) {
    const name = markBlanks(search);
    options.unshift({
      value: search,
      label: available.includes(search) ? name : t("Use “{name}”", { name }),
    });
  }
  return (
    <div className="ui-entries">
      <EntryList
        entries={names.map((text, index) => ({ key: String(index), text }))}
        listLabel={listLabel}
        removeLabel={(name) => t("Remove {name}", { name })}
        disabled={disabled}
        onRemove={(key) => onChange(names.filter((_, index) => String(index) !== key))}
      />
      <Combobox
        value={null}
        onValueChange={(name) => onChange(multiple ? [...names, name] : [name])}
        options={options}
        onOpenChange={setOpen}
        onSearch={setSearch}
        searchLabel={t("Search or type a name")}
        emptyText={page === null ? null : request && !page ? t("Loading…") : t("Type a name")}
        placeholder={
          names.length === 0
            ? (placeholder ?? t("Choose or type a name"))
            : multiple
              ? t("Add another")
              : t("Change")
        }
        disabled={disabled}
        more={
          page === null ? (
            <ListFailure onRetry={() => setRetry((n) => n + 1)}>
              {t("Could not load choices.")}
            </ListFailure>
          ) : hasMore ? (
            <LoadMore hasMore onMore={more} />
          ) : page && page.more !== 0 ? (
            <p className="ui-listbox__empty" role="status">
              {page.more === null
                ? t("More choices available")
                : t("{count} more", { count: page.more })}
            </p>
          ) : null
        }
      />
    </div>
  );
}

/** A form's text representation. Split the first colon only, since a detail may contain others. */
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
  const rows = useMemo(() => {
    const lines = control.multiple ? value.split(control.commas ? /[\n,]/ : "\n") : [value];
    return lines
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const at = control.detailLabel ? line.indexOf(":") : -1;
        const name = at < 0 ? line : line.slice(0, at);
        return {
          name: control.commas || control.detailLabel ? name.trim() : name,
          detail: at < 0 ? "" : line.slice(at + 1).trimStart(),
        };
      });
  }, [control, value]);
  const names = useMemo(() => rows.map((row) => row.name), [rows]);
  const write = (items: typeof rows) =>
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
        names={names}
        multiple={control.multiple}
        ask={ask}
        disabled={disabled}
        onChange={(next) =>
          write(next.map((name) => rows.find((row) => row.name === name) ?? { name, detail: "" }))
        }
      />
      {control.detailLabel
        ? rows.map((row, index) => (
            <Field key={index} label={`${control.detailLabel} · ${row.name}`}>
              <TextField
                value={row.detail}
                disabled={disabled}
                onChange={(event) =>
                  write(
                    rows.map((item, at) =>
                      at === index ? { ...item, detail: event.target.value } : item,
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
