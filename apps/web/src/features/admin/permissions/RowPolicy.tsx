import {
  type ColumnInfo,
  type Expr,
  type Field,
  type RelationInfo,
  type TableMetadata,
  toRelationInfo,
  walkExpr,
} from "@novi/core";
import {
  type FunctionRegistry,
  type FunctionSupport,
  filterText,
  humanize,
  type ListsWritten,
  listsApart,
  resolveTableExpression,
  uncomputable,
} from "@novi/query";
import { useId } from "react";
import { useFunctions } from "../../../functions.tsx";
import { t } from "../../../i18n/index.ts";
import { Phrase, PhraseAdd } from "../../../ui/index.ts";
import { useReportZone } from "../../filters/index.ts";
import { ConditionEditor, readAttributeCondition } from "./ConditionEditor.tsx";
import { conditionsOf, isJoined, policyOf } from "./rules.ts";

/**
 * A row policy: a condition over a table's columns, which may compare a
 * column with a person's attribute. It is written as the question page
 * writes filters: each condition a phrase, joined by "and", edited in place.
 */

/**
 * A condition in words: "Region is the person's region", "Status is Paid",
 * its times said on `timeZone`'s clock, the one they are edited on.
 */
function conditionText(
  condition: Expr,
  relation: RelationInfo,
  { functions, timeZone }: { functions: FunctionRegistry; timeZone: string },
  lists?: ListsWritten,
): string {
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
  return filterText(
    resolveTableExpression(condition, relation, { functions }).expr,
    timeZone,
    lists,
  );
}

interface PolicySaying {
  functions: FunctionRegistry;
  /** The functions the table's data source can compute; undefined when not known. */
  supports: FunctionSupport | undefined;
  timeZone: string;
}

/** What a row policy says: each condition with its words and what is wrong with it, and all that is wrong. */
function policySays(policy: Expr | undefined, relation: RelationInfo, saying: PolicySaying) {
  const conditions = conditionsOf(policy).map((condition) => ({
    condition,
    text: conditionText(condition, relation, saying),
    problem: uncomputable(condition, relation, saying),
  }));
  const wrong = [...new Set(conditions.flatMap(({ problem }) => problem ?? []))].join(" ");
  return { conditions, wrong };
}

/** The table a policy is on as far as the policy tells: its columns, named as they are by default. */
function impliedRelation(policy: Expr): RelationInfo {
  const columns = new Map<string, ColumnInfo>();
  const add = (name: string, baseType: ColumnInfo["baseType"]) =>
    columns.set(name, {
      name,
      displayName: humanize(name),
      baseType,
      databaseType: null,
      semanticType: null,
      temporalStorage: null,
      primaryKey: false,
      foreignKey: null,
      visibility: "visible",
      display: null,
      fingerprint: null,
    });
  walkExpr(policy, (expr) => {
    if (expr.type === "column" && !columns.has(expr.name)) add(expr.name, "string");
    if (expr.type !== "call") return;
    // A column compared with a time is one, and its operators are worded so.
    const time = expr.args.find((arg) => arg.type === "literal" && arg.as?.startsWith("date"));
    if (time?.type !== "literal") return;
    for (const arg of expr.args)
      if (arg.type === "column") add(arg.name, time.as === "date" ? "date" : "datetime");
  });
  return { schema: null, name: "", displayName: "", columns: [...columns.values()] };
}

/**
 * What a row policy says, in one line: "Region is the person's region and
 * Status is Paid", with a condition made of others in brackets beside
 * another. Without the table's fields, as for `policyWords`.
 *
 * `versions` are what it is read beside, each as its policies, itself
 * among them: its lists of values are then written so that every value not
 * in all of them is seen.
 */
export function policyText(
  policy: Expr,
  table: TableMetadata | undefined,
  saying: Pick<PolicySaying, "functions" | "timeZone">,
  versions?: readonly (readonly Expr[])[],
): string {
  const relation = table ? toRelationInfo(table) : impliedRelation(policy);
  const resolved = (expr: Expr) => resolveTableExpression(expr, relation, saying).expr;
  const lists =
    versions &&
    listsApart(
      versions.map((policies) => policies.map(resolved)),
      saying.timeZone,
    );
  const conditions = conditionsOf(policy);
  return conditions
    .map((condition) => {
      const text = conditionText(condition, relation, saying, lists);
      return conditions.length > 1 && isJoined(condition) ? `(${text})` : text;
    })
    .join(` ${t("and")} `);
}

/**
 * The words a row policy is found by: what `RowPolicy` says of it, and its
 * columns' names in the database. Without the table's fields (`table`),
 * its columns are said by the names they have by default.
 */
export function policyWords(
  policy: Expr,
  table: TableMetadata | undefined,
  saying: PolicySaying,
): string {
  const relation = table ? toRelationInfo(table) : impliedRelation(policy);
  const { wrong } = policySays(policy, relation, saying);
  const names: string[] = [];
  walkExpr(policy, (expr) => {
    if (expr.type === "column") names.push(expr.name);
  });
  return [t("only rows where"), policyText(policy, table, saying), wrong, ...names].join(" ");
}

export interface RowPolicyProps {
  /** Names the policy for assistive technology: "Analysts on Orders". */
  label: string;
  policy: Expr | undefined;
  relation: RelationInfo;
  /** The table's fields, for their values. */
  fields: readonly Field[];
  /** The functions the table's data source can compute; undefined when not known. */
  supports: FunctionSupport | undefined;
  /** Attribute names people have, offered when comparing with one. */
  attributes: readonly string[];
  onChange: (policy: Expr | undefined) => void;
}

/**
 * The rows a grant shows: all of them until limited, then the conditions
 * they must meet. A condition the data source cannot compute, which the
 * server refuses to save, is marked and says why until it is changed or
 * removed.
 */
export function RowPolicy({
  label,
  policy,
  relation,
  fields,
  supports,
  attributes,
  onChange,
}: RowPolicyProps) {
  const functions = useFunctions();
  const problemId = useId();
  const timeZone = useReportZone(undefined);
  const { conditions, wrong } = policySays(policy, relation, { functions, supports, timeZone });
  const replace = (index: number, next: Expr | null) => {
    const list = conditions.map(({ condition }) => condition);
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
          supports={supports}
          attributes={attributes}
          applyLabel={t("Limit rows")}
          onApply={(condition) => {
            onChange(policyOf([...conditionsOf(policy), condition]));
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
    <>
      <p className="perm-policy">
        <span>{t("only rows where")}</span>{" "}
        {conditions.map(({ condition, text, problem }, index) => {
          return (
            // By what it holds, not its words, which the report's zone, once known, may change.
            <span key={`${index}:${JSON.stringify(condition)}`}>
              {index > 0 ? <span> {t("and")} </span> : null}
              <Phrase
                kind={t("Row condition")}
                label={
                  problem === undefined
                    ? t("Rows of {what}: {condition}", { what: label, condition: text })
                    : t("Rows of {what}: {condition}, has a problem", {
                        what: label,
                        condition: text,
                      })
                }
                className={problem === undefined ? undefined : "perm-policy__wrong"}
                describedBy={problem === undefined ? undefined : problemId}
                done={false}
                onRemove={() => replace(index, null)}
                editor={({ close }) => (
                  <ConditionEditor
                    relation={relation}
                    fields={fields}
                    supports={supports}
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
      {wrong === "" ? null : (
        <p className="perm-policy__problem" id={problemId}>
          {wrong}
        </p>
      )}
    </>
  );
}
