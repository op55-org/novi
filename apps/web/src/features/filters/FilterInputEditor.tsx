import type { BaseType, Field } from "@novi/core";
import { type FilterInput, familyOf, type OperatorChoice } from "@novi/query";
import { t } from "../../i18n/index.ts";
import { DateField, TextField } from "../../ui/index.ts";
import { DateRange, RelativePeriod } from "./time.tsx";
import { fieldValuesSource, ValuesEditor } from "./values.tsx";

/** What an operator's editor starts from; null for an operator with no editor. */
export function emptyInput(choice: OperatorChoice | undefined): FilterInput | null {
  switch (choice?.editor) {
    case "none":
      return { editor: "none" };
    case "one":
      return { editor: "one", value: "" };
    case "two":
      return { editor: "two", from: "", to: "" };
    case "list":
      return { editor: "list", values: [] };
    case "date":
      return { editor: "date", value: "" };
    case "date-range":
      return { editor: "date-range", from: null, to: null };
    case "relative":
      return {
        editor: "relative",
        period: { direction: "last", amount: 30, unit: "day", includeCurrent: false },
      };
    default:
      return null;
  }
}

/**
 * The control for a filter's values, by the editor its operator needs
 * (`operatorsFor`). Each changes what it shows and keeps the rest of the
 * input (whether a text match is case sensitive, say): a filter that loses
 * an option when its value is edited shows other rows.
 */
export function FilterInputEditor({
  input,
  onChange,
  type,
  label,
  field,
  timeZone,
  inclusiveEnd,
  dash = false,
  errorId,
}: {
  input: FilterInput;
  onChange: (input: FilterInput) => void;
  /** The column's type, and its name for a person. */
  type: BaseType;
  label: string;
  /** The column's field, for its values; undefined for a column that is none. */
  field: Field | undefined;
  /** The zone a range of days is in, and how an instant that ends one reads (`DateRange`). */
  timeZone: string;
  inclusiveEnd?: boolean;
  /** Whether a dash stands between two numbers. */
  dash?: boolean;
  /** The element that says what is wrong with the value, while something is. */
  errorId: string | undefined;
}) {
  const numeric = familyOf(type) === "number";
  switch (input.editor) {
    case "none":
      return null;
    case "one":
      return (
        <TextField
          aria-label={t("Value")}
          size="compact"
          inputMode={numeric ? "decimal" : undefined}
          value={String(input.value)}
          onChange={(event) => onChange({ ...input, value: event.target.value })}
          invalid={errorId !== undefined}
          aria-describedby={errorId}
          autoFocus
        />
      );
    case "two":
      return (
        <div className="filter-pair">
          <TextField
            aria-label={t("From")}
            placeholder={t("From")}
            size="compact"
            inputMode="decimal"
            value={String(input.from)}
            onChange={(event) => onChange({ ...input, from: event.target.value })}
            autoFocus
          />
          {dash ? <span aria-hidden>–</span> : null}
          <TextField
            aria-label={t("To")}
            placeholder={t("To")}
            size="compact"
            inputMode="decimal"
            value={String(input.to)}
            onChange={(event) => onChange({ ...input, to: event.target.value })}
          />
        </div>
      );
    case "list":
      return (
        <ValuesEditor
          source={fieldValuesSource(field)}
          values={input.values}
          onChange={(values) => onChange({ ...input, values })}
          numeric={numeric}
          label={label}
        />
      );
    case "date":
      return (
        <DateField
          size="compact"
          aria-label={t("Date")}
          day={input.value || null}
          onDayChange={(value) => onChange({ ...input, value: value ?? "" })}
        />
      );
    case "date-range":
      return (
        <DateRange
          input={input}
          onChange={onChange}
          timeZone={timeZone}
          inclusiveEnd={inclusiveEnd}
        />
      );
    case "relative":
      return (
        <RelativePeriod
          period={input.period}
          onChange={(period) => onChange({ ...input, period })}
        />
      );
  }
}
