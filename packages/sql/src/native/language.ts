import type { NativeSyntax } from "@novi/core";
import type { Dialect } from "../dialect.ts";
import type { RenderTarget } from "../sql.ts";

/**
 * A language a data source's questions may be written in by hand. An engine
 * declares the languages it takes, the first its default; a native question
 * names one by its id (`NativeQuery.language`), and is run as a request of
 * that kind (`RunRequest.kind`: `sql` for an engine's SQL).
 */
export interface NativeLanguage {
  /** Its id: lowercase letters, digits, and `-`. `sql` is an engine's SQL. */
  id: string;
  /** Its name as people see it (`InfluxQL`). */
  displayName: string;
  /**
   * How its text is written (strings, names, comments, the engine's own
   * placeholders), so template tags are found only where they are tags and
   * the one-statement check cannot be fooled: data, which the app's editor
   * reads too (`templateTags` in `@novi/query`).
   */
  syntax: NativeSyntax;
  /** How its names are quoted and its values bound, as placeholders apart from the text. */
  target: RenderTarget;
  /**
   * The dialect a field filter's condition is written in: set for the
   * engine's SQL alone (`sqlLanguage`), whose questions alone take field
   * filters and may be built on. Any other language takes value tags only.
   */
  dialect?: Dialect | undefined;
}

/** The id of an engine's SQL as a language questions are written in (`NativeQuery.language`). */
export const SQL_LANGUAGE = "sql";

/** An engine's SQL as a language questions are written in: its dialect's. */
export function sqlLanguage(dialect: Dialect): NativeLanguage {
  return {
    id: SQL_LANGUAGE,
    displayName: "SQL",
    syntax: dialect.syntax,
    target: dialect,
    dialect,
  };
}
