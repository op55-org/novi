import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { NativeSyntax, TableSummary } from "@novi/core";
import type { SqlCatalog, TableName } from "./source.ts";
import { nameInSql, tableInSql } from "./syntax.ts";

/**
 * Completion of the data source's tables and fields as the person may see
 * them, read a part at a time: tables whose name holds the word being
 * typed (one search, of at most a part), and the fields of a table named
 * before a dot or read by the statement (`from orders`, `join customers
 * c`). Names are inserted as the engine quotes them where they must be.
 * Keywords come from CodeMirror's SQL support beside this.
 */

/** A name as SQL writes it, bare or quoted: one part of a dotted name. */
const NAME_PART = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
/** Dotted parts before the word being typed: `orders.`, `"Sales".orders.`. */
const QUALIFIER = new RegExp(`((?:${NAME_PART}\\.)+)$`);
/** A table a statement reads, with its alias: `from sales.orders o`, `join customers as c`. */
const READS = new RegExp(
  `\\b(?:from|join)\\s+(${NAME_PART}(?:\\.${NAME_PART})*)(?:\\s+(?:as\\s+)?(${NAME_PART}))?`,
  "gi",
);
/** Words that follow a table and are not its alias. */
const NOT_ALIAS = new Set(
  "where group order having limit offset join left right inner outer full cross on using union except intersect natural window fetch for".split(
    " ",
  ),
);

/** The parts of a dotted name, unquoted. */
function partsOf(dotted: string): string[] {
  const parts: string[] = [];
  const part = new RegExp(NAME_PART, "y");
  let at = 0;
  while (at < dotted.length) {
    part.lastIndex = at;
    const match = part.exec(dotted);
    if (!match) break;
    parts.push(unquote(match[0]));
    at = part.lastIndex;
    if (dotted[at] === ".") at += 1;
  }
  return parts;
}

function unquote(name: string): string {
  const first = name[0];
  if (first === '"') return name.slice(1, -1).replaceAll('""', '"');
  if (first === "`") return name.slice(1, -1).replaceAll("``", "`");
  if (first === "[") return name.slice(1, -1);
  return name;
}

/** A table name from its parts: `orders`, or `sales.orders`. */
function tableName(parts: readonly string[]): TableName | undefined {
  const name = parts.at(-1);
  if (name === undefined) return undefined;
  return { schema: parts.length > 1 ? (parts.at(-2) ?? null) : null, name };
}

/** The statement around `pos`: from the `;` before it to the one after. */
function statementAround(text: string, pos: number): string {
  const start = text.lastIndexOf(";", pos - 1) + 1;
  const end = text.indexOf(";", pos);
  return text.slice(start, end === -1 ? text.length : end);
}

/** The tables a statement reads, by the alias or name it uses for each. */
function tablesRead(statement: string): Map<string, TableName> {
  const read = new Map<string, TableName>();
  for (const match of statement.matchAll(READS)) {
    const name = tableName(partsOf(match[1] ?? ""));
    if (!name) continue;
    read.set(name.name.toLowerCase(), name);
    const alias = match[2] === undefined ? undefined : unquote(match[2]);
    if (alias && !NOT_ALIAS.has(alias.toLowerCase())) read.set(alias.toLowerCase(), name);
  }
  return read;
}

const tableOption = (table: TableSummary, syntax: NativeSyntax): Completion => ({
  label: table.name,
  detail: table.schema ?? undefined,
  info: table.displayName === table.name ? undefined : table.displayName,
  type: "class",
  apply: tableInSql(table, syntax),
});

/** The completion source of a data source's catalog, for CodeMirror's SQL language data. */
export function catalogCompletion(catalog: SqlCatalog, syntax: NativeSyntax) {
  const fieldOptions = async (table: TableSummary): Promise<Completion[]> =>
    (await catalog.fields(table)).map((field) => ({
      label: field.name,
      detail: table.name,
      info: field.displayName === field.name ? undefined : field.displayName,
      type: "property",
      apply: nameInSql(field.name, syntax),
    }));

  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(/[A-Za-z_][\w$]*$/);
    const from = word?.from ?? context.pos;
    const typed = word?.text ?? "";
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, from - line.from);
    const qualifier = QUALIFIER.exec(before);
    if (!word && !qualifier && !context.explicit) return null;
    const text = context.state.doc.toString();
    const read = tablesRead(statementAround(text, context.pos));

    try {
      if (qualifier) {
        // After `x.`: the fields of the table `x` names or stands for, or the tables of schema `x`.
        const parts = partsOf((qualifier[1] ?? "").slice(0, -1));
        const named =
          parts.length === 1 ? read.get((parts[0] ?? "").toLowerCase()) : tableName(parts);
        const table = named ? await catalog.table(named) : undefined;
        if (table) return { from, options: await fieldOptions(table), validFor: /^[\w$]*$/ };
        if (parts.length !== 1) return null;
        const { tables, complete } = await catalog.tables(typed);
        const inSchema = tables.filter((each) => each.schema === parts[0]);
        return {
          from,
          options: inSchema.map((each) => ({
            ...tableOption(each, syntax),
            apply: nameInSql(each.name, syntax),
          })),
          ...(complete ? { validFor: /^[\w$]*$/ } : {}),
        };
      }
      const [found, fields] = await Promise.all([
        catalog.tables(typed),
        Promise.all(
          [
            ...new Map(
              [...read.values()].map((each) => [`${each.schema}.${each.name}`, each]),
            ).values(),
          ].map(async (name) => {
            const table = await catalog.table(name);
            return table ? fieldOptions(table) : [];
          }),
        ),
      ]);
      if (context.aborted) return null;
      return {
        from,
        options: [...found.tables.map((each) => tableOption(each, syntax)), ...fields.flat()],
        ...(found.complete ? { validFor: /^[\w$]*$/ } : {}),
      };
    } catch {
      // A catalog that cannot be read offers nothing; keywords still complete.
      return null;
    }
  };
}
