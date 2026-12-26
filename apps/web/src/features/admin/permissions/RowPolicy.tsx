import type { Expr, Field, RelationInfo } from "@novi/core";
import { filterText, resolveTableExpression } from "@novi/query";
import { t } from "../../../i18n/index.ts";
import { Phrase, PhraseAdd } from "../../../ui/index.ts";
import { useReportZone } from "../../filters/index.ts";
import { ConditionEditor, readAttributeCondition } from "./ConditionEditor.tsx";

/**
 * A row policy: a condition over a table's columns, which may compare a
 * column with a person's attribute. It is written as the question page
 * writes filters: each condition a phrase, joined by "and", edited in place.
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

/**
 * A condition in words: "Region is the person's region", "Status is Paid",
 * its times said on `timeZone`'s clock, the one they are edited on.
 */
export function conditionText(condition: Expr, relation: RelationInfo, timeZone: string): string {
  const attribute = readAttributeCondition(condition);
  if (attribute) {
    const name = attribute.column;
    const label = relation.columns.find((each) => each.name === name)?.displayName ?? name;
    return attribute.operator === "="
      ? t("{column} is the person's {attribute}", { column: label, attribute: attribute.name })
      : t("{column} is not the person's {attribute}", {
          column: label,
          attribute: attribute.name,
        });
  }
  return filterText(resolveTableExpression(condition, relation).expr, timeZone);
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
  const timeZone = useReportZone(undefined);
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
        const text = conditionText(condition, relation, timeZone);
        return (
          // By what it holds, not its words, which the report's zone, once known, may change.
          <span key={`${index}:${JSON.stringify(condition)}`}>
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
