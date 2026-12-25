import {
  asItLooks,
  type FieldOrigin,
  type NativeQuery,
  type NativeSyntax,
  type Parameter,
  type ParameterTarget,
  type Query,
} from "@novi/core";
import { choiceLabels, exprText, humanize } from "./display.ts";
import { generatedName } from "./names.ts";
import { filterOptions } from "./parameters.ts";
import type {
  From,
  ResolvedExpr,
  ResolvedQuery,
  ResolvedRelation,
  ResolvedStage,
  ScopeColumn,
} from "./resolved.ts";
import { lex } from "./template.ts";

type Question = (id: string) => ResolvedQuery | null | undefined;

/** A field qualified even when the query reading it belongs to another source. */
export type InputField = Required<
  Pick<FieldOrigin, "datasourceId" | "schema" | "table" | "column">
> & { role: "value" | "used" };

function collect(unique: Map<string, InputField>, field: InputField, returned: boolean) {
  const { datasourceId, schema, table, column } = field;
  const key = JSON.stringify([datasourceId, schema, table, column]);
  // A branch can return the very field tested in its condition.
  if (unique.get(key)?.role !== "value")
    unique.set(key, returned ? field : { ...field, role: "used" });
}

/** An expression, with the stage and the query it stands in. */
interface Place {
  query: ResolvedQuery;
  stage: ResolvedStage;
  expr: ResolvedExpr;
}

/** Where a column read from a step before or a saved question is defined. */
function defined({ query, stage, expr }: Place, question?: Question): Place | undefined {
  if (expr.kind !== "column" || expr.column.read.type === "table") return;
  const { from, read } = expr.column;
  const relation =
    from.kind === "join" ? stage.joins.find((j) => j.alias === from.alias)?.source : stage.input;
  const source = relation?.type === "question" ? question?.(relation.questionId) : query;
  const before =
    relation?.type === "stage" ? source?.stages[relation.index] : source?.stages.at(-1);
  const output = before?.outputs[read.index];
  if (!source || !before || !output) return;
  return { query: source, stage: before, expr: output.expr };
}

/** What an output calculates, in words, found through the steps and saved questions it comes
 * from. Nothing for a field given as it is, whatever name it is given under. */
function calculation(place: Place, question?: Question): string | undefined {
  const { expr } = place;
  if (expr.kind === "custom") return calculation({ ...place, expr: expr.definition }, question);
  const at = defined(place, question);
  if (at) return calculation(at, question);
  return expr.kind === "column" ? undefined : exprText(expr);
}

function trace(question?: Question) {
  // Definitions can be shared by many references in the same expression.
  const known = new Map<ResolvedExpr, InputField[]>();
  function fields(query: ResolvedQuery, stage: ResolvedStage, expr: ResolvedExpr): InputField[] {
    const found = known.get(expr);
    if (found) return found;
    const result = inputs(query, stage, expr);
    known.set(expr, result);
    return result;
  }
  function inputs(query: ResolvedQuery, stage: ResolvedStage, expr: ResolvedExpr): InputField[] {
    if (expr.kind === "custom") return fields(query, stage, expr.definition);
    if (expr.kind === "call") {
      const unique = new Map<string, InputField>();
      const values = expr.fn.valueArguments ?? "all";
      const returned = typeof values === "function" ? new Set(values(expr)) : values;
      for (const [index, arg] of expr.args.entries()) {
        const pass = returned === "all" || (returned !== "none" && returned.has(index));
        for (const field of fields(query, stage, arg)) collect(unique, field, pass);
      }
      return [...unique.values()];
    }
    if (expr.kind === "output") {
      const output = stage.outputs[expr.index];
      return output ? fields(query, stage, output.expr) : [];
    }
    if (expr.kind !== "column") return [];
    const { read, field } = expr.column;
    if (read.type === "table") {
      if (!field) return [];
      const { schema, table, column, datasourceId = query.query.datasourceId } = field;
      return [{ datasourceId, schema, table, column, role: "value" }];
    }
    const at = defined({ query, stage, expr }, question);
    return at ? fields(at.query, at.stage, at.expr) : [];
  }
  return fields;
}

/** Fields supplying each result and what it calculates from them, excluding fields used only
 * for matching, ordering or filtering rows. Native sources remain opaque. */
export function outputFields(query: ResolvedQuery, question?: Question) {
  const stage = query.stages.at(-1);
  const fields = trace(question);
  return stage
    ? stage.outputs.map(({ name, expr }) => ({
        name,
        fields: fields(query, stage, expr),
        calculation: calculation({ query, stage, expr }, question),
      }))
    : [];
}

/** Inputs that affect which rows or groups appear and in what order.
 * Keep these separate from the values of individual outputs. */
export function rowFields(query: ResolvedQuery, question?: Question) {
  const fields = trace(question);
  const seen = new Set<ResolvedQuery>();
  const used = new Map<string, InputField>();
  function visit(source: ResolvedQuery) {
    if (seen.has(source)) return;
    seen.add(source);
    for (const stage of source.stages) {
      for (const relation of [stage.input, ...stage.joins.map((j) => j.source)]) {
        if (relation.type !== "question") continue;
        const nested = question?.(relation.questionId);
        if (nested) visit(nested);
      }
      for (const expr of [
        ...stage.filters,
        ...stage.joins.map((j) => j.on),
        ...stage.breakouts.map((b) => b.expr),
        ...stage.orderBy.map((o) => o.expr),
      ]) {
        for (const field of fields(source, stage, expr)) collect(used, field, false);
      }
      for (const { key, table, target } of stage.via) {
        const datasourceId = source.query.datasourceId;
        if (key.field) {
          const { schema, table, column } = key.field;
          collect(
            used,
            {
              datasourceId: key.field.datasourceId ?? datasourceId,
              schema,
              table,
              column,
              role: "used",
            },
            false,
          );
        }
        collect(
          used,
          {
            datasourceId,
            schema: table.schema,
            table: table.table,
            column: target.name,
            role: "used",
          },
          false,
        );
      }
    }
  }
  visit(query);
  return [...used.values()];
}

function targetValue(stage?: ResolvedStage) {
  const filter = stage?.filters.at(-1);
  // The artificial not-null test is not part of the listed value.
  return filter?.kind === "call" && filter.fn.name === "not-null" ? filter.args[0] : undefined;
}

/** Trace the one target added by withFilterTargets, including a column
 * the question does not select and a calculation made before grouping. */
export function choiceFields(
  query: ResolvedQuery,
  target: Extract<ParameterTarget, { type: "column" }>,
  question?: Question,
) {
  const stage = query.stages[target.stage];
  const value = targetValue(stage);
  return stage && value ? trace(question)(query, stage, value) : [];
}

const segment = (name: string) => (/[."→·]|^\s|\s$/u.test(name) ? JSON.stringify(name) : name);

/** The name of a table's column, with its place there where the name of another looks the same. */
export const columnWords = (column: string, columns: readonly { name: string }[]): string =>
  choiceLabels(columns.map(({ name }) => ({ name, displayName: name }))).get(column) ?? column;

/** A readable field path that preserves the boundaries of its names. */
export function fieldPath({
  schema,
  table,
  column,
}: Pick<InputField, "schema" | "table" | "column">) {
  return [...(schema === null ? [] : [schema]), table, column].map(segment).join(".");
}

/** A column or a calculation a filter of a stage can land on, told from every other of the stage. */
const landing = (from: From | null, name: string) =>
  JSON.stringify([
    from?.kind,
    from?.kind === "join" ? from.alias : from?.kind === "via" ? from.path : [],
    name,
  ]);

/**
 * Where a filter of `stage` can land, in the words a person reads, each looking different from
 * every other (`asItLooks`). A column reads as the join, saved question or lookup it comes
 * through and its heading. Those that would look alike, wherever they come from, are told by the
 * name a person or a database wrote. Where those names look alike too, or Novi made them for a
 * SQL output, they say nothing: such a column, and whatever still looks alike, is told by its
 * place.
 */
function destinations(stage: ResolvedStage): ReadonlyMap<string, string> {
  const found: { key: string; name: string; label: string }[] = [];
  const add = (
    from: From,
    relation: ResolvedRelation | null,
    columns: readonly Pick<ScopeColumn, "name" | "displayName" | "choiceLabel">[],
  ) => {
    const road: string[] = [];
    if (from.kind === "via") road.push(`via ${from.path.map(segment).join(" → ")}`);
    if (from.kind === "join") road.push(segment(from.alias));
    if (relation?.type === "question") road.push(segment(relation.name));
    for (const { name, displayName, choiceLabel } of columns) {
      const heading = generatedName(name) ? (choiceLabel ?? displayName) : displayName;
      found.push({ key: landing(from, name), name, label: [...road, heading].join(" → ") });
    }
  };
  add({ kind: "source" }, stage.input, stage.inputColumns);
  for (const { alias, source, columns } of stage.joins)
    add({ kind: "join", alias }, source, columns);
  for (const { path, relation } of stage.via) add({ kind: "via", path }, null, relation.columns);
  for (const { name, displayName, expr } of stage.custom)
    found.push({
      key: landing(null, name),
      name,
      label: `${displayName ?? humanize(name)} (${exprText(expr)})`,
    });
  // The names behind each label, as both look.
  const named = new Map<string, Set<string>>();
  for (const { name, label } of found) {
    const look = asItLooks(label);
    named.set(look, (named.get(look) ?? new Set()).add(asItLooks(name)));
  }
  return choiceLabels(
    found.map(({ key, name, label }) => {
      const told = (named.get(asItLooks(label))?.size ?? 0) > 1 && !generatedName(name);
      return { name: key, displayName: told ? `${label} (${segment(name)})` : label };
    }),
  );
}

/** Where a single wire lands. Only direct fields can be identified by their
 * physical path alone. Keep the role of a join, a saved output or a calculation. */
export function filterDestination(target: ParameterTarget, query?: ResolvedQuery | null) {
  if (target.type === "tag") return { label: `{{${target.name}}}`, direct: true };
  const stage = query?.stages[target.stage];
  const value = targetValue(stage);
  const step = (query?.stages.length ?? 1) > 1 ? `Step ${target.stage + 1} · ` : "";
  const from = value?.kind === "column" ? value.column.from : null;
  const name =
    value?.kind === "column" ? value.column.name : value?.kind === "custom" ? value.name : null;
  const label = stage && name !== null ? destinations(stage).get(landing(from, name)) : undefined;
  return {
    label: step + (label ?? humanize(target.column.name)),
    direct: !step && from?.kind === "source" && stage?.input.type === "table",
  };
}

/** Only target-backed controls that list values request a field from the source. */
export function listsTargets(parameter: Parameter) {
  return parameter.values?.source === "targets" && filterOptions(parameter).list;
}

/** A list reads one stage of a builder, or the field bound to a SQL filter.
 * A plain SQL variable has no list to read. */
export function choiceSource(query: Query, target: ParameterTarget) {
  if (target.type === "column")
    return query.type === "structured" ? { type: "column" as const, query, target } : null;
  if (query.type !== "native") return null;
  const tag = query.tags.find((t) => t.name === target.name);
  if (tag?.kind !== "field-filter" || !tag.field) return null;
  const { schema, table, column } = tag.field;
  return {
    type: "field" as const,
    field: { datasourceId: query.datasourceId, schema, table, column, role: "value" as const },
  };
}

/** A field filter binds a table. An identifier can be an alias, and even
 * a statement without the identifier can compute the name at execution. */
export function sqlTableUse(
  { text, tags }: Pick<NativeQuery, "text" | "tags">,
  syntax: NativeSyntax | undefined,
  table: string,
) {
  const identifiers = new Set<string>();
  let start = 0;
  function plain(end: number) {
    const words = text.slice(start, end).replaceAll(/\{\{[^}]*\}\}/gu, " ");
    for (const word of words.toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? []) identifiers.add(word);
  }
  if (syntax) {
    lex(text, syntax, (kind, from, to) => {
      plain(from);
      if (kind === "identifier") {
        const quote = text.charAt(from);
        identifiers.add(
          text
            .slice(from + 1, to - 1)
            .replaceAll(quote + quote, quote)
            .toLowerCase(),
        );
      }
      start = to;
    });
    plain(text.length);
  }
  const names = (name: string) => identifiers.has(name.toLowerCase());
  const bound = tags.some((tag) => tag.kind === "field-filter" && tag.field?.table === table);
  return { kind: bound ? "field" : names(table) ? "identifier" : "possible", names } as const;
}
