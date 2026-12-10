import type { DatasourceSummary, NativeQuery, NativeSyntax, SourceLanguage } from "@novi/core";
import { lex, sqlName, sqlTableName, templateTags } from "@novi/query";

/**
 * The one place the editor reads what an engine declares of the languages
 * it takes (`SourceLanguage`, in the data source's summary): their names,
 * their lexical rules (`NativeSyntax`), and which is SQL. Highlighting,
 * quoting names, and finding tags all go through here, with the server's
 * own lexer (`@novi/query`), so the editor knows SQL in general and
 * nothing of any engine or language by name.
 */

/** The languages a source's questions may be written in; none when its engine is not available here. */
export function languagesOf(source: DatasourceSummary): readonly SourceLanguage[] {
  return source.languages ?? [];
}

/** The language a query is in: the one it names, or its source's first; undefined when the source has no such language. */
export function languageOf(
  source: DatasourceSummary,
  query: Pick<NativeQuery, "language">,
): SourceLanguage | undefined {
  const languages = languagesOf(source);
  return query.language === undefined
    ? languages[0]
    : languages.find((language) => language.id === query.language);
}

/** The source's SQL, which a built question is copied into. */
export function sqlOf(source: DatasourceSummary): SourceLanguage | undefined {
  return languagesOf(source).find((language) => language.sql);
}

/**
 * `query` in `language` of `source`: named by its id, or not named when it
 * is the source's first, as every query saved before languages reads.
 */
export function inLanguage<T extends NativeQuery>(
  query: T,
  source: DatasourceSummary,
  language: SourceLanguage,
): T {
  const { language: _language, ...rest } = query;
  return languagesOf(source)[0]?.id === language.id
    ? (rest as T)
    : ({ ...rest, language: language.id } as T);
}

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
