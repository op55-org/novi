import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { type NativeSyntax, storedName, type TableSummary } from "@novi/core";
import { sqlCompletion } from "@novi/query";
import type { SqlCatalog } from "./source.ts";
import { nameInSql, tableInSql } from "./syntax.ts";

/**
 * Completion of the data source's tables and fields as the person may see
 * them, read a part at a time: tables whose name holds the word being
 * typed (one search, of at most a part), and the fields of a table named
 * before a dot or read by the statement (`from orders`, `join customers
 * c`). Names are inserted as the engine quotes them where they must be.
 * Keywords come from CodeMirror's SQL support beside this.
 */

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
    (await catalog.fields(table)).map((field) => {
      const name = storedName(field);
      return {
        label: name,
        detail: table.name,
        info: field.displayName === name ? undefined : field.displayName,
        type: "property",
        apply: nameInSql(name, syntax),
      };
    });

  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(/[A-Za-z_][\w$]*$/);
    const from = word?.from ?? context.pos;
    const typed = word?.text ?? "";
    if (!word && !context.explicit && !context.matchBefore(/\.$/)) return null;
    const position = sqlCompletion(context.state.doc.toString(), from, syntax);
    if (!position) return null;
    const ignoreCase = syntax.identifierCase === "insensitive";
    try {
      if (position.table) {
        const table = await catalog.table(position.table, ignoreCase);
        if (!table || context.aborted) return null;
        return { from, options: await fieldOptions(table), validFor: /^[\w$]*$/ };
      }
      const [found, fields] = await Promise.all([
        catalog.tables(typed, position.schema, ignoreCase),
        Promise.all(
          (position.relation ? [] : position.reads).map(async (name) => {
            const table = await catalog.table(name, ignoreCase);
            return table ? fieldOptions(table) : [];
          }),
        ),
      ]);
      if (context.aborted) return null;
      return {
        from,
        options: [
          ...found.tables.map((each) =>
            position.schema === undefined
              ? tableOption(each, syntax)
              : {
                  ...tableOption(each, syntax),
                  apply: nameInSql(each.name, syntax),
                },
          ),
          ...fields.flat(),
        ],
        ...(found.complete ? { validFor: /^[\w$]*$/ } : {}),
      };
    } catch {
      // A catalog that cannot be read offers nothing; keywords still complete.
      return null;
    }
  };
}
