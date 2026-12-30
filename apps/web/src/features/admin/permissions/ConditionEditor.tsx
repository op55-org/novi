import type { Expr, Field, RelationInfo } from "@novi/core";
import {
  buildFilter,
  columnType,
  type FilterInput,
  type FunctionRegistry,
  type FunctionSupport,
  familyOf,
  operatorsFor,
  readFilterExpr,
} from "@novi/query";
import { type FormEvent, type RefObject, useId, useState } from "react";
import { useFunctions } from "../../../functions.tsx";
import { t } from "../../../i18n/index.ts";
import { Button, Select, TextField, useValueFocus } from "../../../ui/index.ts";
import { emptyInput, FilterInputEditor, useReportZone } from "../../filters/index.ts";
import { useHoldsDraft } from "./useGrantDraft.ts";

/**
 * One condition of a row policy: a column of the table, then how it is
 * compared. The operators are the ones `operatorsFor` offers for the
 * column's type on the data source, built and read back with `buildFilter` and
 * `readFilterExpr`, with the value lists and the controls of time the
 * question page's filters use. A row policy may also compare a column with
 * a person's attribute, which the server puts in its place.
 */

/** How a policy compares a column with a person's attribute. */
type AttributeOperator = "=" | "!=";

/** A comparison of a column with a person's attribute, read back; undefined for anything else. */
export function readAttributeCondition(
  expr: Expr,
): { column: string; operator: AttributeOperator; name: string } | undefined {
  if (expr.type !== "call" || (expr.fn !== "=" && expr.fn !== "!=")) return undefined;
  const [column, value] = expr.args;
  if (expr.args.length !== 2 || column?.type !== "column" || value?.type !== "attribute") {
    return undefined;
  }
  return { column: column.name, operator: expr.fn, name: value.name };
}

/** What a condition's editor starts from. */
type Reading =
  | { kind: "attribute"; operator: AttributeOperator; name: string }
  | { kind: "operator"; operator: string; input: FilterInput };

/** A condition read back for its editor: its column, and how it compares it; undefined when it cannot be. */
function readCondition(
  condition: Expr,
  relation: RelationInfo,
  functions: FunctionRegistry,
): { column: string; reading: Reading } | undefined {
  const attribute = readAttributeCondition(condition);
  if (attribute) {
    return {
      column: attribute.column,
      reading: { kind: "attribute", operator: attribute.operator, name: attribute.name },
    };
  }
  if (condition.type !== "call") return undefined;
  const subject = condition.args[0];
  if (subject?.type !== "column") return undefined;
  const column = relation.columns.find((each) => each.name === subject.name);
  if (!column) return undefined;
  const read = readFilterExpr(condition, columnType(column), { functions });
  return read.kind === "operator"
    ? {
        column: subject.name,
        reading: { kind: "operator", operator: read.operator, input: read.input },
      }
    : undefined;
}

const ATTRIBUTE_CHOICES: Record<string, AttributeOperator> = {
  "attribute:=": "=",
  "attribute:!=": "!=",
};

export interface ConditionEditorProps {
  relation: RelationInfo;
  /** The table's fields, for their values. */
  fields: readonly Field[];
  /** The functions the table's data source can compute, which run its policies; undefined when not known. */
  supports: FunctionSupport | undefined;
  /** Attribute names people have, offered when comparing with one. */
  attributes: readonly string[];
  /** The condition being changed; absent for a new one. */
  condition?: Expr;
  applyLabel: string;
  onApply: (condition: Expr) => void;
}

/**
 * A column, then the comparison for it. While it is open the draft it is
 * for is held, and it goes on with the table as it was read when it opened:
 * nothing read meanwhile takes away what is being written.
 */
export function ConditionEditor(props: ConditionEditorProps) {
  const { condition } = props;
  useHoldsDraft();
  const functions = useFunctions();
  const [{ relation, fields, read }] = useState(() => ({
    relation: props.relation,
    fields: props.fields,
    read: condition ? readCondition(condition, props.relation, functions) : undefined,
  }));
  const [column, setColumn] = useState<string | null>(read?.column ?? null);
  const part = useValueFocus<HTMLDivElement>();
  if (condition && !read) {
    return (
      <p className="perm-note">{t("This condition cannot be changed here. It can be removed.")}</p>
    );
  }
  return (
    <div ref={part} className="perm-condition">
      <Select
        aria-label={t("Column")}
        size="compact"
        value={column}
        placeholder={t("Choose a column")}
        onValueChange={setColumn}
        leadsTo={part}
        options={relation.columns.map((each) => ({ value: each.name, label: each.displayName }))}
      />
      {column ? (
        <Comparison
          key={column}
          {...props}
          relation={relation}
          fields={fields}
          column={column}
          part={part}
          reading={read?.column === column ? read.reading : undefined}
        />
      ) : null}
    </div>
  );
}

/** How one column is compared: an operator and its values, or a person's attribute. Enter applies. */
function Comparison({
  relation,
  fields,
  supports,
  attributes,
  applyLabel,
  onApply,
  column,
  part,
  reading,
}: ConditionEditorProps & {
  column: string;
  /** What holds the comparison: the control that takes its value has the keyboard. */
  part: RefObject<HTMLElement | null>;
  reading: Reading | undefined;
}) {
  const errorId = useId();
  const listId = useId();
  const info = relation.columns.find((each) => each.name === column);
  const type = info ? columnType(info) : "unknown";
  const family = familyOf(type);
  const listing = { functions: useFunctions(), supports };
  const operators = operatorsFor(type, listing);
  const comparesAttributes = family !== "temporal" && family !== "boolean";
  const [operator, setOperator] = useState(
    reading?.kind === "attribute"
      ? `attribute:${reading.operator}`
      : (reading?.operator ?? (comparesAttributes ? "attribute:=" : (operators[0]?.fn ?? ""))),
  );
  const choice = operators.find((candidate) => candidate.fn === operator);
  const [input, setInput] = useState<FilterInput | null>(
    reading?.kind === "operator" ? reading.input : emptyInput(choice),
  );
  const [attribute, setAttribute] = useState(reading?.kind === "attribute" ? reading.name : "");
  const [tried, setTried] = useState(false);
  const ref: Expr = { type: "column", name: column };
  const attributeOperator = ATTRIBUTE_CHOICES[operator];

  const built: Expr | { error: string } | null = attributeOperator
    ? attribute.trim() === ""
      ? { error: t("Choose an attribute.") }
      : {
          type: "call",
          fn: attributeOperator,
          args: [ref, { type: "attribute", name: attribute.trim() }],
        }
    : input
      ? buildFilter({ ref, baseType: type }, operator, input, listing)
      : null;
  const error = built && "error" in built ? built.error : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (built && !("error" in built)) onApply(built);
  };

  const invalid = tried && error !== null;
  // A policy's days are days of the instance's report zone, as a question's are.
  const timeZone = useReportZone(undefined);
  const options = [
    ...(comparesAttributes
      ? [
          { value: "attribute:=", label: t("is the person's") },
          { value: "attribute:!=", label: t("is not the person's") },
        ]
      : []),
    ...operators.map((each) => ({ value: each.fn, label: each.label })),
  ];
  return (
    <form
      className="perm-condition"
      onSubmit={submit}
      noValidate={input?.editor !== "date" && input?.editor !== "date-range"}
    >
      <Select
        aria-label={t("Condition")}
        size="compact"
        value={operator}
        onValueChange={(next) => {
          setOperator(next);
          const nextChoice = operators.find((candidate) => candidate.fn === next);
          setInput((current) =>
            current !== null && current.editor === nextChoice?.editor
              ? current
              : emptyInput(nextChoice),
          );
          setTried(false);
        }}
        leadsTo={part}
        options={options}
      />
      {attributeOperator ? (
        <>
          <TextField
            aria-label={t("Attribute")}
            placeholder={t("Attribute")}
            size="compact"
            list={listId}
            value={attribute}
            onChange={(event) => setAttribute(event.target.value)}
            invalid={invalid}
            aria-describedby={invalid ? errorId : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          <datalist id={listId}>
            {attributes.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </>
      ) : input ? (
        <FilterInputEditor
          input={input}
          onChange={setInput}
          type={type}
          label={info?.displayName ?? column}
          field={fields.find((field) => field.name === column)}
          timeZone={timeZone}
          // "Is within" stops at an instant it names; "is between" includes it.
          inclusiveEnd={operator !== "time-range"}
          errorId={invalid ? errorId : undefined}
        />
      ) : null}
      {invalid ? (
        <p className="perm-condition__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
      <div className="perm-condition__actions">
        <Button type="submit" variant="primary" size="compact">
          {applyLabel}
        </Button>
      </div>
    </form>
  );
}
