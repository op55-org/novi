import {
  type AttributeValue,
  call,
  type Expr,
  lit,
  NoviError,
  type UserAttributes,
  walkExpr,
} from "@novi/core";
import { type ResolveOptions, resolveTableExpression } from "@novi/query";
import type { LoadedTable } from "./metadata.ts";

/**
 * Row policies as a run applies them. A table whose access is limited gets
 * one condition: its policies joined with "or" (each group that gives the
 * table shows its policy's rows), after the person's attributes are put in.
 * The compiler applies it wherever the table is read.
 *
 * | The policy reads | It becomes |
 * | --- | --- |
 * | An attribute holding one value | That value, as a constant |
 * | An attribute holding a list, compared with `=` or `!=` | `in` or `not-in` that list |
 * | An attribute holding a list, among the values of `in` or `not-in` | Its values, in that list |
 * | An attribute holding a list anywhere else | Refused: it cannot be decided what the policy means |
 * | An attribute the person does not have | Nothing: that policy matches no rows |
 *
 * A policy that does not resolve against its table, or is not a condition,
 * refuses the run: a policy is never skipped.
 */

/** The condition limiting a table's rows for a person; undefined when they see every row. */
export function tablePolicy(
  table: LoadedTable,
  attributes: UserAttributes,
  options: ResolveOptions,
): Expr | undefined {
  const rows = table.access.rows;
  if (rows === "all") return undefined;
  const applied = rows.map((policy) => applyAttributes(policy, attributes, table));
  const [only] = applied;
  const policy =
    applied.length === 0 ? lit(false) : applied.length === 1 && only ? only : call("or", applied);
  const resolved = resolveTableExpression(policy, table.relation, options);
  const problem = resolved.diagnostics.find((diagnostic) => diagnostic.severity === "error");
  if (problem || resolved.expr.type !== "boolean") {
    throw new NoviError(
      "forbidden",
      `The row policy on ${table.displayName} cannot be applied${problem ? `: ${problem.message}` : ", because it is not a condition."} Ask an administrator to correct it.`,
    );
  }
  return policy;
}

/** A policy with the person's attributes put in, as the module comment describes. */
export function applyAttributes(
  policy: Expr,
  attributes: UserAttributes,
  table: Pick<LoadedTable, "displayName">,
): Expr {
  let missing = false;
  walkExpr(policy, (node) => {
    if (node.type === "attribute" && !Object.hasOwn(attributes, node.name)) missing = true;
  });
  if (missing) return lit(false);

  const attribute = (name: string): AttributeValue => attributes[name] as AttributeValue;
  const listOf = (expr: Expr): (string | number)[] | undefined => {
    if (expr.type !== "attribute") return undefined;
    const value = attribute(expr.name);
    return Array.isArray(value) ? value : undefined;
  };
  const refuseList = (name: string) =>
    new NoviError(
      "forbidden",
      `The row policy on ${table.displayName} compares with the attribute "${name}", which holds several values, in a way that cannot take several. Ask an administrator to compare it with "is" or "is one of".`,
    );

  const put = (expr: Expr): Expr => {
    if (expr.type === "attribute") {
      const value = attribute(expr.name);
      if (Array.isArray(value)) throw refuseList(expr.name);
      return lit(value);
    }
    if (expr.type !== "call") return expr;
    const [first, second] = expr.args;
    if ((expr.fn === "=" || expr.fn === "!=") && expr.args.length === 2 && first && second) {
      const firstList = listOf(first);
      const secondList = listOf(second);
      if (firstList && secondList) throw refuseList(first.type === "attribute" ? first.name : "");
      const list = firstList ?? secondList;
      if (list) {
        const subject = firstList ? second : first;
        return call(expr.fn === "=" ? "in" : "not-in", [put(subject), ...list.map((v) => lit(v))]);
      }
    }
    if ((expr.fn === "in" || expr.fn === "not-in") && first) {
      if (listOf(first)) throw refuseList(first.type === "attribute" ? first.name : "");
      const values = expr.args.slice(1).flatMap((arg) => {
        const list = listOf(arg);
        return list ? list.map((v) => lit(v)) : [put(arg)];
      });
      return { ...expr, args: [put(first), ...values] };
    }
    return { ...expr, args: expr.args.map(put) };
  };
  return put(policy);
}
