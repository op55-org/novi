/**
 * What a statement carries from the compiler that writes it to the driver
 * that runs it: the kind of each bound value, and what the dialect needs the
 * engine's sessions to have. The compiler (`@novi/sql`) and the drivers
 * (`@novi/connectors`) both read these, so they live here.
 */

/**
 * What a bound value stands for, which decides the cast a dialect writes
 * around its placeholder, the form the value is bound in, and the type an
 * engine with typed parameters declares for it:
 *
 * | Kind | Value given to the dialect | Means |
 * | --- | --- | --- |
 * | `text` | string | Text. |
 * | `integer` | number | A whole number. |
 * | `number` | number | Any number. |
 * | `exact` | decimal digits as text (`-12.50`) | A number kept exactly, of any size a database's exact numbers hold. |
 * | `boolean` | boolean | True or false. |
 * | `date` | `YYYY-MM-DD` | A calendar day. |
 * | `local` | `YYYY-MM-DDTHH:MM:SS.sss` | A wall-clock date and time without a zone. |
 * | `instant` | epoch milliseconds | A point in time. |
 * | `zone` | string | An IANA time zone name, or a zone's changes as a dialect writes them for an engine that reads no zone by name. |
 * | `list` | the engine's text of a list (`[1, 2]`, `['a', 'b']`) | Several values of one kind (its `element`), bound as one where the dialect takes a list as one value (`Dialect.bindList`). |
 *
 * A dialect may bind the value in another form (an instant as ISO text);
 * the kind stays what it stands for. A missing value of any kind is null.
 */
export type ParamKind =
  | "text"
  | "integer"
  | "number"
  | "exact"
  | "boolean"
  | "date"
  | "local"
  | "instant"
  | "zone"
  | "list";

export const PARAM_KINDS: readonly ParamKind[] = [
  "text",
  "integer",
  "number",
  "exact",
  "boolean",
  "date",
  "local",
  "instant",
  "zone",
  "list",
];

/**
 * What a dialect's SQL needs of the engine beyond the server itself, which
 * the engine's driver sets up: declared once by the dialect, handed to the
 * driver when a data source is opened (`ConnectContext.session`), and
 * applied exactly as listed, so the SQL and the sessions it runs in cannot
 * drift apart.
 */
export interface SessionNeeds {
  /**
   * Functions the engine does not have that the SQL calls, which the driver
   * registers on every connection, by name (SQLite's, in
   * `sqlite-functions.ts`). A name the driver does not know is an error.
   */
  functions?: readonly string[] | undefined;
  /**
   * Settings the SQL's meaning depends on, which the driver sends with every
   * statement it runs, by the engine's name for each. A data source whose
   * account may not change one is refused by the connection test, which
   * names it.
   */
  settings?: Readonly<Record<string, string | number | boolean>> | undefined;
}
