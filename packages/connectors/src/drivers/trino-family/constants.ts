import type { ParamKind } from "@novi/core";
import { NoviError } from "@novi/core/engine";
import type { SqlParam } from "../../types.ts";

/**
 * A run's value as a constant of Trino's SQL. Neither Trino nor Athena takes
 * typed parameters: each takes a value for a statement's `?` as an
 * expression beside it (`EXECUTE IMMEDIATE … USING`, Athena's execution
 * parameters), and the statement casts it to its type. What is written here
 * is the whole of what a value can add to a statement:
 *
 * | Value | Constant |
 * | --- | --- |
 * | missing | `NULL` |
 * | true or false | `TRUE`, `FALSE` |
 * | text, a zone, a time, an exact number | a string: between single quotes, each quote inside doubled, which is the one escape such a string has |
 * | a whole number | its digits |
 * | another number | the shortest decimal that is the double, with an exponent, which makes it a `double` (`1.5E0`) |
 *
 * Anything else is refused: a list, a number that is not finite, a value
 * that is not of its kind.
 */
export function constant(value: SqlParam, kind: ParamKind | undefined): string {
  if (value === null) return "NULL";
  if (kind === "list") throw unsent("a list");
  switch (typeof value) {
    case "boolean":
      return value ? "TRUE" : "FALSE";
    case "string":
      return `'${value.replaceAll("'", "''")}'`;
    case "number": {
      if (!Number.isFinite(value)) throw unsent("a number that is not finite");
      if (kind === "integer") {
        if (!Number.isSafeInteger(value)) throw unsent("a whole number past 2^53");
        return Object.is(value, -0) ? "0" : String(value);
      }
      // A double's own text has an exponent past 21 digits (`1e+21`) and before 6 zeros (`1e-7`).
      const [digits, exponent = "0"] = String(value).split("e");
      return `${Object.is(value, -0) ? "-0" : digits}E${Number(exponent)}`;
    }
    default:
      throw unsent("a value of an unknown kind");
  }
}

/** The constants of a run's values, in their order. */
export const constants = (params: readonly SqlParam[], kinds: readonly ParamKind[]): string[] =>
  params.map((value, index) => constant(value, kinds[index]));

/** The refusal of a query longer than `product` takes, by what it would be sent as. */
export const tooLong = (product: string): NoviError =>
  new NoviError(
    "invalid-query",
    `This query is longer than ${product} takes, its values included. Shorten it: use fewer values in its filters, or fewer columns and steps.`,
  );

/** The refusal of a value that no constant is written for: the dialect binds none. */
const unsent = (what: string): NoviError =>
  new NoviError("unsupported", `This data source takes no parameter that is ${what}.`);
