import type { QueryColumn, ResultSet, ToolColumn } from "@novi/core";
import { type EngineDefinition, engineLanguages } from "../engines.ts";
import { BODY_LIMIT_BYTES } from "../http/body.ts";

/**
 * Pieces of tools' answers: columns as tools describe them, rows read out
 * of a result within a bound, sentences as text, and links into the app.
 */

/**
 * The most bytes the rows of one answer take, as JSON. A result past it is
 * cut at the row that would pass it, and the answer says so.
 */
export const ROW_BYTES_PER_CALL = 64 * 1024;

/** The most bytes a whole answer takes, as JSON; a larger one is refused. */
export const ANSWER_BYTES_PER_CALL = 512 * 1024;

/**
 * The same for a tool that answers with one whole thing (`whole` of its
 * definition): what one save may send, so what a person can save an agent
 * can read, with room for what the answer says beside it.
 */
export const WHOLE_BYTES_PER_CALL = BODY_LIMIT_BYTES + 1024 * 1024;

/** What a call may still answer with of rows. The call holds one, and each of its reads takes from it. */
export interface RowAllowance {
  rows: number;
  /** Of `ROW_BYTES_PER_CALL`. */
  bytes: number;
}

/**
 * What a data source's engine takes, as the tools that describe a data
 * source say it, read from the engine's declaration: whether questions can
 * be built on it, and its languages for queries written by hand, by their
 * own names, with what each one's text may hold. Nothing for an engine
 * this server does not have.
 */
export function engineTakes(engine: EngineDefinition | undefined): {
  structured: boolean;
  languages: {
    id: string;
    name: string;
    variables: ("value" | "field-filter")[];
    optionalClauses: boolean;
  }[];
} {
  if (engine === undefined) return { structured: false, languages: [] };
  const { capabilities } = engine.driver;
  return {
    structured: capabilities.structured && engine.dialect !== undefined,
    languages: capabilities.native
      ? engineLanguages(engine).map((language) => ({
          id: language.id,
          name: language.displayName,
          variables: [...language.syntax.tagKinds],
          optionalClauses: language.syntax.optionalClauses,
        }))
      : [],
  };
}

/** A column as tools describe it. */
export function toolColumn(column: QueryColumn): ToolColumn {
  return {
    name: column.name,
    displayName: column.displayName,
    baseType: column.baseType,
    semanticType: column.semanticType ?? null,
  };
}

/** A value of a tool's rows. */
export type Cell = string | number | boolean | null;

/** One cell of a result: times as ISO 8601 text, a dictionary's codes as their text. */
function cell(result: ResultSet, column: number, row: number): Cell {
  const data = result.data[column];
  const encoding = result.columns[column]?.encoding;
  if (data === undefined) return null;
  if (!Array.isArray(data)) {
    const code = data.codes[row];
    return code === undefined || code < 0 ? null : (data.dictionary[code] ?? null);
  }
  const value = data[row] ?? null;
  if (encoding === "epoch-ms" && typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return value;
}

/**
 * The rows of a result as arrays, in its columns' order, up to `maxRows`
 * and `maxBytes` of JSON. Says whether any were left out here.
 */
export function rowsWithin(
  result: ResultSet,
  maxRows: number,
  maxBytes: number,
): { rows: Cell[][]; bytes: number; cut: boolean } {
  const rows: Cell[][] = [];
  let bytes = 2;
  for (let r = 0; r < result.rowCount; r++) {
    if (rows.length >= maxRows) return { rows, bytes, cut: true };
    const row = result.columns.map((_, c) => cell(result, c, r));
    const size = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
    if (bytes + size > maxBytes) return { rows, bytes, cut: true };
    rows.push(row);
    bytes += size;
  }
  return { rows, bytes, cut: false };
}

export { resolvedSentence, sentenceText } from "@novi/query";

/** A link into the app at `path`, on the site people open. */
export function appLink(site: string, path: string): string {
  return new URL(path, site).toString();
}
