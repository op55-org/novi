import type { NativeSyntax } from "@novi/core";
import { lex, sqlName, sqlTableName, templateTags } from "@novi/query";

/**
 * The one place the SQL editor reads an engine's lexical rules
 * (`NativeSyntax`, which the data source's summary carries from its
 * engine's dialect). Highlighting, quoting names, and finding tags all go
 * through here, so the editor knows SQL in general and nothing of any
 * engine by name: what differs between engines is what they declare.
 */

/**
 * The rules CodeMirror's SQL highlighter takes (`SQLDialectSpec` of
 * `@codemirror/lang-sql`), from the engine's: which quotes make strings
 * and names, which comments exist, dollar quoting, backslash escapes.
 * A name quoted in brackets is left to the template's marks: `[[` opens an
 * optional clause, which the highlighter would read as a name.
 */
export interface HighlightRules {
  backslashEscapes: boolean;
  hashComments: boolean;
  spaceAfterDashes: boolean;
  doubleDollarQuotedStrings: boolean;
  doubleQuotedStrings: boolean;
  identifierQuotes: string;
}

export function highlightRules(syntax: NativeSyntax): HighlightRules {
  return {
    backslashEscapes: syntax.strings.some((string) => string.quote === "'" && string.backslash),
    hashComments: syntax.hashComments,
    spaceAfterDashes: syntax.dashCommentNeedsSpace,
    doubleDollarQuotedStrings: syntax.dollarQuotes,
    doubleQuotedStrings: syntax.strings.some((string) => string.quote === '"'),
    identifierQuotes: syntax.identifiers.filter((quote) => quote !== "[").join(""),
  };
}

/** A table as it is written in this engine's SQL: quoted where it must be, in its schema. */
export function tableInSql(table: { schema: string | null; name: string }, syntax: NativeSyntax) {
  return sqlTableName(table, syntax);
}

/** A column's name as it is written in this engine's SQL. */
export function nameInSql(name: string, syntax: NativeSyntax): string {
  return sqlName(name, syntax);
}

/** The tags written in the text, read as the server reads them. */
export function tagsInText(text: string, syntax: NativeSyntax) {
  return templateTags(text, syntax);
}

/** Where each optional clause's `[[` and `]]` are in the text, as the server reads them. */
export function clauseBrackets(text: string, syntax: NativeSyntax): number[] {
  return lex(text, syntax)
    .tokens.filter((token) => token.kind === "open" || token.kind === "close")
    .map((token) => token.start);
}
