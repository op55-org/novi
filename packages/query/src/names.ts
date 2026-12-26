import type { Expr, Join, JoinSource, NativeSyntax, QueryColumn, Stage } from "@novi/core";
import { columnHint, MAX_IDENTIFIER_LENGTH } from "@novi/core";
import { sqlName } from "./template.ts";

export { columnHint, generatedName, missingLabel } from "@novi/core";

/**
 * Names Novi assigns: of joins, custom columns, groupings, and aggregations.
 * A name is made once, when the part is added, from what the part is
 * (`sum_total`, `created_at_month`, `count_2`), and never changes; later
 * stages, chart settings, and dashboard wiring refer to it. What people read
 * is the display name, which is separate.
 */

const MAX_NAME = 64;

/** A database label consisting entirely of whitespace needs a positional read. */
export function blankColumn(name: string): boolean {
  return name.trim().length === 0;
}

/** A join or foreign-key path, used both when planning the read and
 * when naming its output. For long paths use FNV-1a over both bytes
 * of every UTF-16 unit of the complete, unambiguous list of parts.
 * A hint can be shortened without merging names that share a prefix. */
export function joinedName(...parts: string[]): string {
  const name = parts.join("__");
  if (name.length <= MAX_IDENTIFIER_LENGTH) return name;
  const path = JSON.stringify(parts);
  const prime = (1n << 88n) + 315n;
  let hash = 0x6c62272e07bb014262b821756295c58dn;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    hash = BigInt.asUintN(128, (hash ^ BigInt(code & 255)) * prime);
    hash = BigInt.asUintN(128, (hash ^ BigInt(code >>> 8)) * prime);
  }
  const hint = columnHint(parts.at(-1) ?? "") ?? "";
  return `__novi_join_${hash.toString(16).padStart(32, "0")}_${[...hint].slice(0, 80).join("")}`;
}

/** Text as a name: lowercase letters, digits, and `_`, starting with a letter or `_`. */
export function slugify(text: string, fallback = "column"): string {
  let slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (slug === "") slug = fallback;
  if (/^[0-9]/.test(slug)) slug = `_${slug}`;
  // Leave room for a suffix such as `_12`.
  return slug.slice(0, MAX_NAME - 4).replace(/_+$/, "") || fallback;
}

/** `base`, or `base_2`, `base_3`… — the first not in `taken`. */
export function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}_${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * One key per display label in a file. Reserve all the original spellings
 * first, including later ones. Compare as written because protecting a CSV
 * cell against formulas can turn two different labels into the same name.
 */
export function fileColumnNames(
  columns: readonly { displayName: string }[],
  write: (label: string) => string = (label) => label,
): string[] {
  const taken = new Set(columns.map((c) => write(c.displayName)));
  const next = new Map<string, number>();
  return columns.map(({ displayName }) => {
    const base = write(displayName);
    let n = next.get(base);
    if (n === undefined) {
      next.set(base, 2);
      return base;
    }
    let name: string;
    do {
      name = write(`${displayName}_${n++}`);
    } while (taken.has(name));
    next.set(base, n);
    taken.add(name);
    return name;
  });
}

/** The part of a name an expression contributes: a column's name, a function's slug. */
function exprSlug(expr: Expr): string {
  switch (expr.type) {
    case "column":
      return slugify(columnHint(expr.name) ?? "column");
    case "custom":
      return expr.name;
    case "attribute":
      return slugify(expr.name);
    case "literal":
      return "value";
    case "call": {
      const first = expr.args[0];
      if (expr.fn === "time-bucket" && first) {
        return `${exprSlug(first)}_${slugify(String(expr.options?.unit ?? "bucket"))}`;
      }
      if (expr.fn === "time-part" && first) {
        return `${exprSlug(first)}_${slugify(String(expr.options?.part ?? "part"))}`;
      }
      if (expr.fn === "bin" && first) return `${exprSlug(first)}_bins`;
      const fn = slugify(expr.fn, "expression");
      return first && expr.args.length === 1 ? `${fn}_${exprSlug(first)}` : fn;
    }
  }
}

/**
 * A name for a new part of a stage, from its expression or, for custom
 * columns, its display name.
 */
export function suggestName(expr: Expr, displayName?: string): string {
  if (displayName !== undefined && displayName.trim() !== "") return slugify(displayName);
  if (expr.type === "call" && ["+", "-", "*", "/"].includes(expr.fn)) return "expression";
  if (expr.type === "call" && expr.fn === "count" && expr.args.length === 0) return "count";
  return slugify(exprSlug(expr));
}

/** The names a stage's groupings and aggregations use: they share the output. */
export function outputNames(stage: Stage): Set<string> {
  return new Set([
    ...(stage.breakouts ?? []).map((part) => part.name),
    ...(stage.aggregations ?? []).map((part) => part.name),
  ]);
}

/** The names a new custom column must avoid: other custom columns, and what the stage reads. */
export function customNames(stage: Stage, inputNames: Iterable<string> = []): Set<string> {
  return new Set([...(stage.custom ?? []).map((part) => part.name), ...inputNames]);
}

/** An alias for a new join of `source`, unique in the stage. */
export function joinAlias(stage: Stage, source: JoinSource, sourceName?: string): string {
  const base = slugify(sourceName ?? (source.type === "table" ? source.table : "question"), "join");
  return uniqueName(base, new Set((stage.joins ?? []).map((join: Join) => join.alias)));
}

type ListedTable = {
  name: string;
  schema: string | null;
  displayName: string;
  datasourceId: string;
};

/** A table's name in the database, including its schema when it has one. */
export function databaseName(
  table: Pick<ListedTable, "schema" | "name">,
  syntax?: NativeSyntax,
): string {
  const part = (name: string) =>
    /[."\x60[\]]/.test(name)
      ? syntax
        ? sqlName(name, syntax)
        : `"${name.replaceAll('"', '""')}"`
      : name;
  return table.schema === null ? part(table.name) : `${part(table.schema)}.${part(table.name)}`;
}

/**
 * How to tell the tables in one list apart. Mixed lists always name the
 * source. Within a source, prefer the schema to the database name unless
 * two display names coincide even in that schema.
 */
export function tableNames(
  tables: readonly ListedTable[],
  options: {
    sources?: readonly { id: string; name: string }[];
    showSchema?: boolean;
  } = {},
) {
  const sources = new Map(options.sources?.map((source) => [source.id, source.name]));
  const key = (table: ListedTable) => JSON.stringify([table.datasourceId, table.displayName]);
  const place = (table: ListedTable) =>
    JSON.stringify([table.datasourceId, table.schema, table.displayName]);
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const table of tables) {
    for (const id of [key(table), place(table)]) {
      if (names.has(id)) duplicates.add(id);
      names.add(id);
    }
  }
  const describe = (table: ListedTable) => {
    const qualifier = duplicates.has(place(table))
      ? databaseName(table)
      : options.showSchema || duplicates.has(key(table))
        ? table.schema
        : null;
    const detail = [sources.get(table.datasourceId), qualifier].filter(Boolean).join(" · ");
    return {
      label: detail ? `${table.displayName} (${detail})` : table.displayName,
      detail: detail || undefined,
    };
  };
  // A display name may itself look like another row's qualified label.
  // Reserve the final wording, including every qualifier we have added.
  const labels = new Map<string, ReturnType<typeof describe>>();
  const taken = new Set<string>();
  const described = tables.map(describe);
  const counts = new Map<string, number>();
  for (const { label } of described) counts.set(label, (counts.get(label) ?? 0) + 1);
  const identity = (table: ListedTable) =>
    JSON.stringify([table.datasourceId, table.schema, table.name]);
  for (const [index, table] of tables.entries()) {
    const id = identity(table);
    if (labels.has(id)) continue;
    let words = described[index] ?? describe(table);
    const collides = (counts.get(words.label) ?? 0) > 1;
    for (let n = 1; (n === 1 && collides) || taken.has(words.label); n++) {
      const detail = [
        sources.get(table.datasourceId),
        databaseName(table),
        n > 1 ? String(n) : null,
      ]
        .filter(Boolean)
        .join(" · ");
      words = { label: `${table.displayName} (${detail})`, detail };
    }
    taken.add(words.label);
    labels.set(id, words);
  }
  return (table: ListedTable) => labels.get(identity(table)) ?? describe(table);
}

/** Without a recorded label this spelling could stand for a blank, even if it now matches. */
export function legacyFallback(column: QueryColumn, index: number): boolean {
  return column.reportedName === undefined && column.displayName === `column_${index + 1}`;
}
