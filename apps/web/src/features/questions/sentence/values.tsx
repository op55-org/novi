import { type Field, type FilterValue as ListedValue, runRoutes } from "@novi/core";
import type { FilterValue } from "@novi/query";
import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useMemo, useState } from "react";
import { apiQuery } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { Button, Checkbox, matches, Skeleton } from "../../../ui/index.ts";
import { isCompleteValueList } from "../runs.ts";

/**
 * Values to filter by. A field known to have few values is offered as a
 * checklist of its values, when the values route returns all of them; a
 * field with many or unknown values is typed, with the route's matches for
 * what is typed offered as it goes. Values never come from the result on
 * screen: it holds what the question shows, not what the field holds.
 */

/** A profile that counted at most this many values makes a field one with few. */
const FEW_VALUES = 200;
/** Values asked for a checklist: more than a field with few could hold. */
const CHECKLIST_LIMIT = 500;
const SUGGESTION_LIMIT = 20;

/** Whether a field's values are worth listing whole: its profile counted few. */
function fewValues(field: Field | undefined): boolean {
  const count = field?.fingerprint?.distinctCount;
  return typeof count === "number" && count <= FEW_VALUES;
}

export interface ValuesProps {
  /** The field the column's values come from; none for a column made by the query. */
  field: Field | undefined;
  values: readonly FilterValue[];
  onChange: (values: FilterValue[]) => void;
  /** Whether typed values are numbers. */
  numeric: boolean;
  /** Names the values for assistive technology: "Status". */
  label: string;
}

/** The values chosen or typed for a list operator ("is one of", "is none of"). */
export function ValuesEditor(props: ValuesProps) {
  const listed = fewValues(props.field) && props.field !== undefined;
  const all = useQuery({
    ...apiQuery(runRoutes.fieldValues, {
      params: { id: props.field?.id ?? "" },
      query: { limit: CHECKLIST_LIMIT },
    }),
    enabled: listed,
    staleTime: 60_000,
  });
  if (listed && all.isPending) {
    return (
      <div className="question-values__loading" role="status" aria-busy="true">
        <span className="visually-hidden">{t("Loading values")}</span>
        <Skeleton height={20} />
        <Skeleton height={20} />
        <Skeleton height={20} width="70%" />
      </div>
    );
  }
  if (listed && all.data && isCompleteValueList(all.data)) {
    return <Checklist {...props} options={all.data.values} />;
  }
  return <TypedValues {...props} />;
}

function Checklist({
  values,
  onChange,
  label,
  options,
}: ValuesProps & { options: readonly ListedValue[] }) {
  const [search, setSearch] = useState("");
  const chosen = new Set(values.map(String));
  const shown = search.trim()
    ? options.filter((option) => matches(option.label ?? String(option.value), search))
    : options;
  const toggle = (value: FilterValue, on: boolean) => {
    onChange(
      on ? [...values, value] : values.filter((existing) => String(existing) !== String(value)),
    );
  };
  return (
    <div className="question-values">
      {options.length > 8 ? (
        <div className="question-values__search">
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
      <fieldset className="question-values__list">
        <legend className="visually-hidden">{label}</legend>
        {shown.map((option) => (
          <Checkbox
            key={String(option.value)}
            checked={chosen.has(String(option.value))}
            onCheckedChange={(on) => toggle(option.value, on)}
          >
            {option.label ?? String(option.value)}
          </Checkbox>
        ))}
        {shown.length === 0 ? (
          <p className="question-values__none">{t("Nothing matches “{search}”.", { search })}</p>
        ) : null}
      </fieldset>
    </div>
  );
}

/** Values typed one by one, each a chip; the field's values that match what is typed are offered. */
function TypedValues({ field, values, onChange, numeric, label }: ValuesProps) {
  const [text, setText] = useState("");
  const [debounced, setDebounced] = useState("");
  const listId = useId();
  const [active, setActive] = useState(-1);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(text.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [text]);
  const suggestions = useQuery({
    ...apiQuery(runRoutes.fieldValues, {
      params: { id: field?.id ?? "" },
      query: { search: debounced, limit: SUGGESTION_LIMIT },
    }),
    enabled: field !== undefined && !numeric && debounced !== "",
    staleTime: 60_000,
  });
  const offered = useMemo(() => {
    const taken = new Set(values.map(String));
    return (text.trim() === "" ? [] : (suggestions.data?.values ?? [])).filter(
      (option) => !taken.has(String(option.value)),
    );
  }, [suggestions.data, values, text]);

  const add = (value: FilterValue) => {
    if (values.some((existing) => String(existing) === String(value))) return;
    onChange([...values, value]);
    setText("");
    setActive(-1);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && offered.length > 0) {
      event.preventDefault();
      setActive((current) => (current + 1) % offered.length);
    } else if (event.key === "ArrowUp" && offered.length > 0) {
      event.preventDefault();
      setActive((current) => (current <= 0 ? offered.length - 1 : current - 1));
    } else if (event.key === "Enter" && (text.trim() !== "" || active >= 0)) {
      // Adds the value; the form submits only when nothing is being typed.
      event.preventDefault();
      const option = offered[active];
      add(option ? option.value : text.trim());
    } else if (event.key === "Backspace" && text === "" && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  return (
    <div className="question-values">
      {values.length > 0 ? (
        <ul
          className="question-values__chips"
          aria-label={t("Values of {column}", { column: label })}
        >
          {values.map((value) => (
            <li key={String(value)} className="question-values__chip">
              <span>{String(value)}</span>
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
        className="ui-input question-values__input"
        data-size="compact"
        role="combobox"
        aria-label={numeric ? t("Type a number, then Enter") : t("Type a value, then Enter")}
        aria-expanded={offered.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        placeholder={numeric ? t("Type a number, then Enter") : t("Type a value, then Enter")}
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
        className="ui-listbox question-values__suggestions"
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
      {field !== undefined && !numeric && suggestions.data?.truncated ? (
        <p className="question-values__hint">
          {t("More values match. Keep typing to narrow them.")}
        </p>
      ) : null}
      {values.length > 0 ? (
        <Button size="compact" variant="quiet" onClick={() => onChange([])}>
          {t("Clear values")}
        </Button>
      ) : null}
    </div>
  );
}
