import type { Expr, Field, RelationInfo } from "@novi/core";
import { columnType, filterText, readFilterExpr, resolveTableExpression } from "@novi/query";
import { useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Phrase, PhraseAdd, Select } from "../../../ui/index.ts";
import {
  ColumnFilterEditor,
  type ColumnFilterReading,
  fieldValuesSource,
  readAttributeFilter,
} from "../../filters/index.ts";

/**
 * A row policy: a condition over a table's columns, which may compare a
 * column with a person's attribute. It is written as the question page
 * writes filters: each condition a phrase, joined by "and", edited in place
 * with the same editor.
 */

/** A policy's conditions: the parts of an `and`, or the one condition. */
export function conditionsOf(policy: Expr | undefined): Expr[] {
  if (policy === undefined) return [];
  if (policy.type === "call" && policy.fn === "and") return [...policy.args];
  return [policy];
}

/** The policy that holds these conditions; none for none. */
export function policyOf(conditions: readonly Expr[]): Expr | undefined {
  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return { type: "call", fn: "and", args: [...conditions] };
}

/** A condition read back for its editor: its column and what it compares it with. */
function readCondition(
  condition: Expr,
  relation: RelationInfo,
): { column: string; reading: ColumnFilterReading } | undefined {
  const attribute = readAttributeFilter(condition);
  if (attribute && attribute.column.type === "column") {
    return {
      column: attribute.column.name,
      reading: { kind: "attribute", operator: attribute.operator, name: attribute.name },
    };
  }
  if (condition.type !== "call") return undefined;
  const subject = condition.args[0];
  if (subject?.type !== "column") return undefined;
  const column = relation.columns.find((each) => each.name === subject.name);
  if (!column) return undefined;
  const read = readFilterExpr(condition, columnType(column));
  return read.kind === "operator"
    ? {
        column: subject.name,
        reading: { kind: "operator", operator: read.operator, input: read.input },
      }
    : undefined;
}

/** A condition in words: "Region is the person's region", "Status is Paid". */
export function conditionText(condition: Expr, relation: RelationInfo): string {
  const attribute = readAttributeFilter(condition);
  if (attribute && attribute.column.type === "column") {
    const name = attribute.column.name;
    const label = relation.columns.find((each) => each.name === name)?.displayName ?? name;
    return attribute.operator === "="
      ? t("{column} is the person's {attribute}", { column: label, attribute: attribute.name })
      : t("{column} is not the person's {attribute}", {
          column: label,
          attribute: attribute.name,
        });
  }
  return filterText(resolveTableExpression(condition, relation).expr);
}

export interface RowPolicyProps {
  /** Names the policy for assistive technology: "Analysts on Orders". */
  label: string;
  policy: Expr | undefined;
  relation: RelationInfo;
  /** The table's fields, for their values. */
  fields: readonly Field[];
  /** Attribute names people have, offered when comparing with one. */
  attributes: readonly string[];
  onChange: (policy: Expr | undefined) => void;
}

/** The rows a grant shows: all of them until limited, then the conditions they must meet. */
export function RowPolicy({
  label,
  policy,
  relation,
  fields,
  attributes,
  onChange,
}: RowPolicyProps) {
  const conditions = conditionsOf(policy);
  const replace = (index: number, next: Expr | null) => {
    const list = [...conditions];
    if (next === null) list.splice(index, 1);
    else list[index] = next;
    onChange(policyOf(list));
  };
  const add = (
    <PhraseAdd
      label={t("Limit the rows of {what}", { what: label })}
      title={t("Limit rows")}
      editor={({ close }) => (
        <ConditionEditor
          relation={relation}
          fields={fields}
          attributes={attributes}
          applyLabel={t("Limit rows")}
          onApply={(condition) => {
            onChange(policyOf([...conditions, condition]));
            close();
          }}
        />
      )}
    >
      {conditions.length === 0 ? t("limit rows") : null}
    </PhraseAdd>
  );
  if (conditions.length === 0) return <p className="perm-policy">{add}</p>;
  return (
    <p className="perm-policy">
      <span>{t("only rows where")}</span>{" "}
      {conditions.map((condition, index) => {
        const text = conditionText(condition, relation);
        return (
          <span key={`${index}:${text}`}>
            {index > 0 ? <span> {t("and")} </span> : null}
            <Phrase
              kind={t("Row condition")}
              label={t("Rows of {what}: {condition}", { what: label, condition: text })}
              done={false}
              onRemove={() => replace(index, null)}
              editor={({ close }) => (
                <ConditionEditor
                  relation={relation}
                  fields={fields}
                  attributes={attributes}
                  condition={condition}
                  applyLabel={t("Update")}
                  onApply={(next) => {
                    replace(index, next);
                    close();
                  }}
                />
              )}
            >
              {text}
            </Phrase>
          </span>
        );
      })}{" "}
      {add}
    </p>
  );
}

/** One condition: a column, then the filter editor for it. */
function ConditionEditor({
  relation,
  fields,
  attributes,
  condition,
  applyLabel,
  onApply,
}: {
  relation: RelationInfo;
  fields: readonly Field[];
  attributes: readonly string[];
  condition?: Expr;
  applyLabel: string;
  onApply: (condition: Expr) => void;
}) {
  const read = condition ? readCondition(condition, relation) : undefined;
  const [column, setColumn] = useState<string | null>(read?.column ?? null);
  const info = relation.columns.find((each) => each.name === column);
  if (condition && !read) {
    return (
      <p className="perm-note">{t("This condition cannot be changed here. It can be removed.")}</p>
    );
  }
  return (
    <div className="perm-condition">
      <Select
        aria-label={t("Column")}
        size="compact"
        value={column}
        placeholder={t("Choose a column")}
        onValueChange={setColumn}
        options={relation.columns.map((each) => ({ value: each.name, label: each.displayName }))}
      />
      {info ? (
        <ColumnFilterEditor
          key={info.name}
          column={{
            ref: { type: "column", name: info.name },
            baseType: columnType(info),
            label: info.displayName,
          }}
          reading={read?.column === info.name ? read.reading : undefined}
          valuesSource={fieldValuesSource(fields.find((field) => field.name === info.name))}
          applyLabel={applyLabel}
          onApply={onApply}
          attributes={attributes}
        />
      ) : null}
    </div>
  );
}
