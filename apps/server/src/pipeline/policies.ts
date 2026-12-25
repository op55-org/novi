import {
  type AttributeValue,
  type BaseType,
  call,
  type Expr,
  type LiteralExpr,
  lit,
  NoviError,
  type UserAttributes,
  walkExpr,
} from "@novi/core";
import { numberLiteral, type ResolveOptions, resolveTableExpression } from "@novi/query";
import { holdsExactNumber } from "@novi/sql";
import { eq } from "drizzle-orm";
import { engineOf } from "../datasources/connections.ts";
import type { Executor } from "../db/database.ts";
import { dataSources } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { type LoadedTable, loadRelations } from "./metadata.ts";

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
 * An attribute's value is read as what the policy compares it with, so that
 * how an administrator's form or a sign-in provider happened to write it
 * does not decide whether the policy can be applied:
 *
 * | Compared with | The value is read as |
 * | --- | --- |
 * | A number | A number, exactly: text of digits becomes an exact number, never a rounded one |
 * | True or false | `true` or `false`, from the text of either |
 * | Text | Text: a number or a truth value as it is written |
 * | Anything else | As it is |
 *
 * A value that cannot be read as what it is compared with refuses the run,
 * naming the attribute, and so does a number with more digits than the
 * data source's engine holds: it is never rounded to one the engine does
 * hold, which could be another person's. A policy that does not resolve
 * against its table, or is not a condition, refuses the run: a policy is
 * never skipped.
 */

/**
 * Whether the data source's engine holds a number of these exact digits as
 * written (`holdsExactNumber` of its dialect).
 */
export type HoldsNumber = (digits: string) => boolean;

/** What `tablePolicy` asks of a data source's dialect; without one, every number is taken as held. */
export function holdsNumber(
  dialect: Parameters<typeof holdsExactNumber>[0] | undefined,
): HoldsNumber {
  return dialect ? (digits) => holdsExactNumber(dialect, digits) : () => true;
}

/** The types a number is compared as. */
const NUMBERS: ReadonlySet<BaseType> = new Set<BaseType>(["integer", "decimal", "float"]);

/** The condition limiting a table's rows for a person; undefined when they see every row. */
export function tablePolicy(
  table: Pick<LoadedTable, "displayName" | "relation" | "access">,
  attributes: UserAttributes,
  options: ResolveOptions,
  holds: HoldsNumber,
): Expr | undefined {
  const rows = table.access.rows;
  if (rows === "all") return undefined;
  const applied = rows.map((policy) => applyAttributes(policy, attributes, table, options, holds));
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
  table: Pick<LoadedTable, "displayName" | "relation">,
  options: ResolveOptions = {},
  holds: HoldsNumber = () => true,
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

  const refuseValue = (name: string, what: string) =>
    new NoviError(
      "forbidden",
      `The row policy on ${table.displayName} compares ${what} with the attribute "${name}", whose value is not one. Ask an administrator to correct the attribute.`,
    );

  /**
   * What a call's attributes are compared with: the type of its first
   * argument that is a column or a calculation, as it resolves on the
   * table. Undefined when it has none, or that does not resolve.
   */
  const comparedWith = (args: readonly Expr[]): BaseType | undefined => {
    const subject = args.find((arg) => arg.type !== "attribute" && arg.type !== "literal");
    if (subject === undefined) return undefined;
    const type = resolveTableExpression(subject, table.relation, options).expr.type;
    return type === "unknown" ? undefined : type;
  };

  /** One value of an attribute as a constant of the type it is compared with. */
  const constant = (
    name: string,
    value: string | number | boolean,
    type: BaseType | undefined,
  ): LiteralExpr => {
    if (type !== undefined && NUMBERS.has(type) && typeof value === "string") {
      const number = numberLiteral(value);
      if (number === undefined) throw refuseValue(name, "a number");
      if (number.as === "number" && !holds(number.value)) {
        throw new NoviError(
          "forbidden",
          `The row policy on ${table.displayName} compares a number with the attribute "${name}", whose value ${number.value} this data source cannot hold exactly. Ask an administrator to correct the attribute.`,
        );
      }
      return lit(number.value, number.as);
    }
    if (type === "boolean" && typeof value === "string") {
      if (value !== "true" && value !== "false") throw refuseValue(name, "true or false");
      return lit(value === "true");
    }
    if (type === "string" && typeof value !== "string") return lit(String(value));
    return lit(value);
  };

  const put = (expr: Expr, type?: BaseType): Expr => {
    if (expr.type === "attribute") {
      const value = attribute(expr.name);
      if (Array.isArray(value)) throw refuseList(expr.name);
      return constant(expr.name, value, type);
    }
    if (expr.type !== "call") return expr;
    const among = expr.args.some((arg) => arg.type === "attribute")
      ? comparedWith(expr.args)
      : undefined;
    const nameOf = (arg: Expr) => (arg.type === "attribute" ? arg.name : "");
    const [first, second] = expr.args;
    if ((expr.fn === "=" || expr.fn === "!=") && expr.args.length === 2 && first && second) {
      const firstList = listOf(first);
      const secondList = listOf(second);
      if (firstList && secondList) throw refuseList(nameOf(first));
      const list = firstList ?? secondList;
      if (list) {
        const subject = firstList ? second : first;
        const name = nameOf(firstList ? first : second);
        return call(expr.fn === "=" ? "in" : "not-in", [
          put(subject, among),
          ...list.map((value) => constant(name, value, among)),
        ]);
      }
    }
    if ((expr.fn === "in" || expr.fn === "not-in") && first) {
      if (listOf(first)) throw refuseList(nameOf(first));
      const values = expr.args.slice(1).flatMap((arg) => {
        const list = listOf(arg);
        return list ? list.map((value) => constant(nameOf(arg), value, among)) : [put(arg, among)];
      });
      return { ...expr, args: [put(first, among), ...values] };
    }
    return { ...expr, args: expr.args.map((arg) => put(arg, among)) };
  };
  return put(policy);
}

/**
 * What a row policy of a data source with `engine` is checked with: the
 * functions that engine can compute, since a table's rows are limited where
 * they are read, whatever they are combined with after.
 */
export function policyOptions(
  services: Pick<Services, "engines" | "pipeline">,
  engine: string,
): ResolveOptions {
  const dialect = services.engines.get(engine)?.dialect;
  return {
    functions: services.pipeline.functions,
    ...(dialect ? { supports: services.pipeline.supported(dialect) } : {}),
  };
}

/** What a policy that calls such a function is refused with, by its diagnostic. */
const UNCOMPUTED: ReadonlySet<string> = new Set(["unknown-function", "unsupported-function"]);

/**
 * Refuses, as it is saved, a policy with a function its data source cannot
 * compute: applied, it would keep every row from the people it limits.
 */
export function checkPolicyCalls(
  policy: Expr,
  table: Pick<LoadedTable, "displayName" | "relation">,
  options: ResolveOptions,
): void {
  const { diagnostics } = resolveTableExpression(policy, table.relation, options);
  const problem = diagnostics.find((diagnostic) => UNCOMPUTED.has(diagnostic.code));
  if (problem === undefined) return;
  throw new NoviError(
    "invalid-request",
    `The row policy on ${table.displayName} cannot be saved: ${problem.message} Compare the column another way.`,
  );
}

/**
 * Which of these tables' row policies cannot be applied for a person with
 * `attributes`, and why: by table id, what a run of theirs that reads the
 * table is refused with. A table whose policies can be applied is left
 * out. It applies them as a run does (`tablePolicy`), so the page that
 * explains a person's access says what the pipeline will do.
 */
export async function policyProblems(
  services: Pick<Services, "engines" | "pipeline"> & { db: Executor },
  datasourceId: string,
  limited: readonly { tableId: string; policies: Expr[] }[],
  attributes: UserAttributes,
  proposed?: ReadonlyMap<string, Pick<LoadedTable, "displayName" | "relation">>,
): Promise<Map<string, string>> {
  const problems = new Map<string, string>();
  if (limited.length === 0) return problems;
  const [source] = await services.db
    .select({ engine: dataSources.engine })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) return problems;
  const dialect = engineOf(services.engines, source.engine).dialect;
  const options = policyOptions(services, source.engine);
  const relations =
    proposed ??
    (await loadRelations(
      services.db,
      datasourceId,
      limited.map((table) => table.tableId),
    ));
  for (const { tableId, policies } of limited) {
    const table = relations.get(tableId);
    if (!table) {
      problems.set(tableId, "This table is unavailable.");
      continue;
    }
    try {
      tablePolicy(
        { ...table, access: { level: "view", rows: policies } },
        attributes,
        options,
        holdsNumber(dialect),
      );
    } catch (error) {
      if (!(error instanceof NoviError)) throw error;
      problems.set(tableId, error.message);
    }
  }
  return problems;
}
