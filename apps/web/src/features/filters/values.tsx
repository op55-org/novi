import "./filters.css";
import {
  type Field,
  type FilterValues,
  type FilterValue as ListedValue,
  runRoutes,
} from "@novi/core";
import { markBlanks } from "@novi/query";
import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useMemo, useState } from "react";
import { call } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Button, Checkbox, ListFailure, matches, Skeleton } from "../../ui/index.ts";

/**
 * Values to filter by, for the question builder and a dashboard's filter
 * bar. A list known to be short is offered as a checklist of its values
 * when the server returns all of them; a list that is long, incomplete, or
 * took too long is typed, with the server's matches for what is typed
 * offered as it goes. Values never come from a result on screen: it holds
 * what a question shows, not what a column holds.
 */

/** A value chosen or typed. */
export type ChosenValue = string | number | boolean;

/** A complete fixed list, or a field's or dashboard filter's values route. */
export type ValuesSource = RemoteValues | { source: "list"; options: readonly ListedValue[] };

interface RemoteValues {
  /** Names the list for the cache: the same key gives the same values. */
  key: readonly unknown[];
  /** Asks for the values containing `search` (all when absent), at most `limit`. */
  list(search: string | undefined, limit: number, signal: AbortSignal): Promise<FilterValues>;
  /** Whether the whole list is worth asking for first, to offer it as a checklist. */
  whole: boolean;
}

/**
 * Whether a value list holds all of its values, so a checklist of them
 * leaves nothing out. An incomplete one (more values than listed, or
 * listing took too long) is searched instead.
 */
export function isCompleteValueList(values: FilterValues): boolean {
  return !values.truncated && !values.timedOut;
}

/** A profile that counted at most this many values makes a field one with few. */
const FEW_VALUES = 200;

/** Whether a field's values are worth listing whole: its profile counted few. */
export function fewValues(field: Field | undefined): boolean {
  const count = field?.fingerprint?.distinctCount;
  return typeof count === "number" && count <= FEW_VALUES;
}

/** A field's values, from the field values route (needs `query` on its table). */
export function fieldValuesSource(field: Field | undefined): RemoteValues | null {
  if (field === undefined) return null;
  return {
    key: ["field-values", field.id],
    whole: fewValues(field),
    list: (search, limit, signal) =>
      call(
        runRoutes.fieldValues,
        { params: { id: field.id }, query: search ? { search, limit } : { limit } },
        { signal },
      ),
  };
}

/** Values asked for a checklist: more than a short list could hold. */
const CHECKLIST_LIMIT = 500;
const SUGGESTION_LIMIT = 20;

export interface ValuesProps {
  /** Where the values come from; null for a column no list can be made of (one the query made). */
  source: ValuesSource | null;
  values: readonly ChosenValue[];
  onChange: (values: ChosenValue[]) => void;
  /** Whether typed values are numbers. */
  numeric: boolean;
  /** Names the values for assistive technology: "Status". */
  label: string;
  /** One value at most: choosing one replaces the one before. */
  single?: boolean | undefined;
  /** The filter's comparison key, shared by typed and listed choices. */
  valueKey?: (value: ChosenValue) => string;
  /** What to type, where it is neither plain text nor a number: "Type a day, such as …". */
  placeholder?: string | undefined;
}

/** The values chosen or typed for a list ("is one of", "is none of"), or the one value of a filter that takes one. */
export function ValuesEditor(props: ValuesProps) {
  const { source } = props;
  if (source && "options" in source) {
    return <Checklist {...props} options={source.options} someFailed={false} />;
  }
  return <RequestedValues {...props} source={source} />;
}

type RequestedProps = Omit<ValuesProps, "source"> & { source: RemoteValues | null };

/** The whole list of a source worth asking for whole; asked once for everything that shows it. */
function useWhole(source: RemoteValues | null) {
  return useQuery({
    queryKey: [...(source?.key ?? []), "whole", CHECKLIST_LIMIT],
    queryFn: ({ signal }) => {
      if (!source) throw new Error("There is no list to ask for.");
      return source.list(undefined, CHECKLIST_LIMIT, signal);
    },
    enabled: source?.whole === true,
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * Every value a source holds, once it is known to be all of them;
 * undefined while it is asked for, when only some could be listed, and
 * without a source.
 */
export function useEveryValue(source: ValuesSource | null): readonly ListedValue[] | undefined {
  const remote = source && !("options" in source) ? source : null;
  const { data } = useWhole(remote);
  if (source && "options" in source) return source.options;
  return remote?.whole && data && isCompleteValueList(data) && !data.someFailed
    ? data.values
    : undefined;
}

function RequestedValues(props: RequestedProps) {
  const { source } = props;
  const listed = source?.whole === true;
  const all = useWhole(source);
  if (listed && all.isPending) {
    return (
      <div className="filter-values__loading" role="status" aria-busy="true">
        <span className="visually-hidden">{t("Loading values")}</span>
        <Skeleton height={20} />
        <Skeleton height={20} />
        <Skeleton height={20} width="70%" />
      </div>
    );
  }
  if (listed && all.data && isCompleteValueList(all.data)) {
    return <Checklist {...props} options={all.data.values} someFailed={all.data.someFailed} />;
  }
  const why =
    listed && all.data?.timedOut
      ? t("Listing the values took too long. Type to search them.")
      : listed && all.data?.truncated
        ? t("Too many values to list. Type to search them.")
        : listed && all.isError
          ? t("The values could not be listed. Type the ones you want.")
          : undefined;
  return (
    <TypedValues
      {...props}
      why={why}
      // The list could not be read: Retry reads it again; the values can be typed meanwhile.
      retry={
        listed && all.isError ? { run: () => void all.refetch(), busy: all.isFetching } : undefined
      }
    />
  );
}

function Checklist({
  values,
  onChange,
  label,
  options,
  single,
  someFailed,
  valueKey = String,
}: ValuesProps & { options: readonly ListedValue[]; someFailed: boolean }) {
  const [search, setSearch] = useState("");
  const name = useId();
  const chosen = new Set(values.map(valueKey));
  const shown = search.trim()
    ? options.filter((option) => matches(option.label ?? String(option.value), search))
    : options;
  const toggle = (value: ChosenValue, on: boolean) => {
    if (single) {
      onChange(on ? [value] : []);
      return;
    }
    onChange(
      on ? [...values, value] : values.filter((existing) => valueKey(existing) !== valueKey(value)),
    );
  };
  return (
    <div className="filter-values">
      {options.length > 8 ? (
        <div className="filter-values__search">
          <Search aria-hidden />
          <input
            aria-label={t("Search values")}
            placeholder={t("Search values")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      ) : null}
      <fieldset className="filter-values__list">
        <legend className="visually-hidden">{label}</legend>
        {shown.map((option) =>
          single ? (
            <label key={String(option.value)} className="ui-choice">
              <span className="ui-choice__control">
                <input
                  type="radio"
                  name={name}
                  checked={chosen.has(valueKey(option.value))}
                  onChange={() => toggle(option.value, true)}
                />
                <span className="ui-radio__dot" aria-hidden />
              </span>
              <span className="ui-choice__text">{option.label ?? String(option.value)}</span>
            </label>
          ) : (
            <Checkbox
              key={String(option.value)}
              checked={chosen.has(valueKey(option.value))}
              onCheckedChange={(on) => toggle(option.value, on)}
            >
              {option.label ?? String(option.value)}
            </Checkbox>
          ),
        )}
        {shown.length === 0 ? (
          <p className="filter-values__none">
            {options.length === 0
              ? t("No values to choose from.")
              : t("Nothing matches “{search}”.", { search })}
          </p>
        ) : null}
      </fieldset>
      {someFailed ? (
        <p className="filter-values__hint">{t("Some questions could not list their values.")}</p>
      ) : null}
    </div>
  );
}

/** Values typed one by one, each a chip; the values that match what is typed are offered. */
function TypedValues({
  source,
  values,
  onChange,
  numeric,
  label,
  single,
  why,
  retry,
  valueKey = String,
  placeholder = numeric ? t("Type a number, then Enter") : t("Type a value, then Enter"),
}: RequestedProps & {
  why: string | undefined;
  retry?: { run: () => void; busy: boolean } | undefined;
}) {
  const [text, setText] = useState("");
  const [debounced, setDebounced] = useState("");
  const listId = useId();
  const [active, setActive] = useState(-1);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(text.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [text]);
  const suggestions = useQuery({
    queryKey: [...(source?.key ?? []), "search", debounced, SUGGESTION_LIMIT],
    queryFn: ({ signal }) => {
      if (!source) throw new Error("There is no list to search.");
      return source.list(debounced, SUGGESTION_LIMIT, signal);
    },
    enabled: source !== null && !numeric && debounced !== "",
    staleTime: 60_000,
    retry: false,
  });
  const offered = useMemo(() => {
    const taken = new Set(values.map(valueKey));
    return (text.trim() === "" ? [] : (suggestions.data?.values ?? [])).filter(
      (option) => !taken.has(valueKey(option.value)),
    );
  }, [suggestions.data, values, text, valueKey]);

  const add = (value: ChosenValue) => {
    if (values.some((existing) => valueKey(existing) === valueKey(value))) return;
    onChange(single ? [value] : [...values, value]);
    setText("");
    setActive(-1);
  };
  // Text is kept exactly as typed, blanks too; a number is read without them.
  const typed = numeric ? text.trim() : text;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && offered.length > 0) {
      event.preventDefault();
      setActive((current) => (current + 1) % offered.length);
    } else if (event.key === "ArrowUp" && offered.length > 0) {
      event.preventDefault();
      setActive((current) => (current <= 0 ? offered.length - 1 : current - 1));
    } else if (event.key === "Enter" && (typed !== "" || active >= 0)) {
      // Adds the value; the form submits only when nothing is being typed.
      event.preventDefault();
      const option = offered[active];
      add(option ? option.value : typed);
    } else if (event.key === "Backspace" && text === "" && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  return (
    <div className="filter-values">
      {why && retry ? (
        <ListFailure className="filter-values__hint" onRetry={retry.run} retrying={retry.busy}>
          {why}
        </ListFailure>
      ) : why ? (
        <p className="filter-values__hint">{why}</p>
      ) : null}
      {values.length > 0 ? (
        <ul
          className="filter-values__chips"
          aria-label={t("Values of {column}", { column: label })}
        >
          {values.map((value) => (
            <li key={String(value)} className="filter-values__chip">
              <span>{typeof value === "string" ? markBlanks(value) : String(value)}</span>
              <button
                type="button"
                aria-label={t("Remove {value}", { value: String(value) })}
                onClick={() => onChange(values.filter((existing) => existing !== value))}
              >
                <X aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        className="ui-input filter-values__input"
        data-size="compact"
        role="combobox"
        aria-label={placeholder}
        aria-expanded={offered.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        placeholder={placeholder}
        inputMode={numeric ? "decimal" : undefined}
        value={text}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setText(event.target.value);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
      />
      <div
        className="ui-listbox filter-values__suggestions"
        role="listbox"
        id={listId}
        hidden={offered.length === 0}
        aria-label={t("Matching values")}
      >
        {offered.map((option, index) => (
          // biome-ignore lint/a11y: an option the field drives through aria-activedescendant.
          <div
            key={String(option.value)}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === active}
            className="ui-item"
            data-active={index === active ? "true" : undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => add(option.value)}
          >
            <span className="ui-item__label">{option.label ?? String(option.value)}</span>
          </div>
        ))}
      </div>
      {source !== null && !numeric && suggestions.data?.truncated ? (
        <p className="filter-values__hint">{t("More match. Keep typing.")}</p>
      ) : null}
      {values.length > 0 ? (
        <Button size="compact" variant="quiet" onClick={() => onChange([])}>
          {t("Clear values")}
        </Button>
      ) : null}
    </div>
  );
}
