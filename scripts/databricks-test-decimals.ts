// Databricks' arithmetic on exact numbers, for the tests that have no
// warehouse to ask (`packages/sql`, `apps/server`): the values of the sums,
// differences, and products a statement computes for each row of a table, as
// text, or the error it ends with. Written from the SQL reference (`cast`,
// `try_cast`, "ANSI_MODE", `raise_error`, "SQL data type rules"), in either
// setting of ANSI_MODE. What the reference does not say is taken as the worst
// it could be: a result whose type would pass 38 digits loses digits after
// the point, rounded without an error, as Apache Spark's does.
//
// It reads the few forms Novi writes these in, and refuses any other: it does
// not answer for SQL it does not know.

/** A number type's digits, and how many of them follow the point. */
interface Digits {
  precision: number;
  scale: number;
}

/** The table a statement reads: its columns' types, and its rows as text. */
export interface TestTable {
  columns: Readonly<Record<string, string>>;
  rows: readonly Readonly<Record<string, string | null>>[];
}

/** What a statement gives: rows, or how it fails, as the API says it. */
export type Computed =
  | { columns: [name: string, type: string][]; rows: (string | null)[][] }
  | { fails: { code: string; message: string; sqlState: string } };

/** What an expression is before a row is read: an exact number, a whole number of its own type, or neither. */
type Kind = "decimal" | "whole" | "text" | "condition" | "nothing";

interface Expression {
  kind: Kind;
  digits: Digits;
  /** Its value for a row: a count of its last places, a text, or whether it holds; null where it is missing. */
  of: (row: Readonly<Record<string, string | null>>) => bigint | string | boolean | null;
}

/** An error the statement ends with. */
class Raised extends Error {
  readonly sqlState: string;
  constructor(message: string, sqlState: string) {
    super(message);
    this.sqlState = sqlState;
  }
}

const MOST = 38;
const NONE: Digits = { precision: 0, scale: 0 };
const WHOLE_TYPES: Readonly<Record<string, number>> = { INT: 10, BIGINT: 19 };

const typeText = ({ precision, scale }: Digits): string => `DECIMAL(${precision},${scale})`;

/** A plain decimal as a count of its last places. */
function read(text: string): { units: bigint; scale: number } {
  const found = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (found === null) throw new Error(`Not a number: ${text}`);
  const [, sign = "", whole = "", places = ""] = found;
  const units = BigInt(`${whole}${places}` || "0");
  return { units: sign === "-" ? -units : units, scale: places.length };
}

/** A count of `scale` places as text, every place written. */
export function write(units: bigint, scale: number): string {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  const at = digits.length - scale;
  const text = scale === 0 ? digits : `${digits.slice(0, at)}.${digits.slice(at)}`;
  return units < 0n ? `-${text}` : text;
}

/** `units` of `from` places as units of `to`, halves away from zero. */
function rescaled(units: bigint, from: number, to: number): bigint {
  if (to >= from) return units * 10n ** BigInt(to - from);
  const factor = 10n ** BigInt(from - to);
  const size = units < 0n ? -units : units;
  const kept = size / factor + ((size % factor) * 2n >= factor ? 1n : 0n);
  return units < 0n ? -kept : kept;
}

const within = (units: bigint, { precision }: Digits): boolean =>
  (units < 0n ? -units : units) < 10n ** BigInt(precision);

/** A result's type past 38 digits: digits after the point go first, but six of them. */
function bounded({ precision, scale }: Digits): Digits {
  if (precision <= MOST) return { precision, scale };
  return { precision: MOST, scale: Math.max(MOST - (precision - scale), Math.min(scale, 6)) };
}

const TOKEN =
  /\s*(?:(`(?:``|[^`])*`)|('(?:[^'\\]|\\.)*')|(:\w+)|(\d+)|([A-Za-z_]\w*)|([(),.*+=-]))/y;

/**
 * Works out `SELECT … FROM … AS t0` for each row of `table`, with ANSI_MODE
 * on or off (`ansi`). `values`: the bound ones, by their names.
 */
export function compute(
  statement: string,
  values: Readonly<Record<string, string | null>>,
  table: TestTable,
  ansi: boolean,
): Computed {
  // A comment before it is the driver's label.
  const text = statement.replace(/^\/\*.*?\*\/\s*/s, "").trimEnd();
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const found = TOKEN.exec(text);
    if (found === null) throw new Error(`Not SQL these tests read: ${text.slice(at, at + 60)}`);
    tokens.push(found[0].trim());
  }
  let next = 0;
  const peek = (): string => tokens[next] ?? "";
  const take = (expected?: string): string => {
    const token = peek();
    if (token === "" || (expected !== undefined && token.toUpperCase() !== expected)) {
      throw new Error(`Expected ${expected ?? "more"}, not “${token}”: ${text}`);
    }
    next += 1;
    return token;
  };
  const follows = (expected: string): boolean => {
    if (peek().toUpperCase() !== expected) return false;
    next += 1;
    return true;
  };
  const name = (): string => take().replace(/^`|`$/g, "");

  /** A value past its type: an error with ANSI_MODE on, missing with it off. */
  const past = (condition: string): null => {
    if (ansi)
      throw new Raised(`[${condition}] The value is out of range. SQLSTATE: 22003`, "22003");
    return null;
  };

  const exact = (value: Expression): Expression => {
    if (value.kind !== "decimal") throw new Error(`Not computed in decimals: ${text}`);
    return value;
  };

  const type = (): Digits => {
    if (take().toUpperCase() !== "DECIMAL") throw new Error(`Not a cast to a decimal: ${text}`);
    take("(");
    const precision = Number(take());
    take(",");
    const scale = Number(take());
    take(")");
    if (precision < 1 || precision > MOST || scale > precision) {
      throw new Error(`No type ${typeText({ precision, scale })}`);
    }
    return { precision, scale };
  };

  const cast = (quiet: boolean): Expression => {
    take("(");
    const from = expression();
    take("AS");
    const digits = type();
    take(")");
    return {
      kind: "decimal",
      digits,
      of: (row) => {
        const value = from.of(row);
        if (value === null) return null;
        const { units, scale } =
          typeof value === "bigint" ? { units: value, scale: from.digits.scale } : read(`${value}`);
        const fitted = rescaled(units, scale, digits.scale);
        if (within(fitted, digits)) return fitted;
        return quiet ? null : past("NUMERIC_VALUE_OUT_OF_RANGE.WITH_SUGGESTION");
      },
    };
  };

  const operation = (left: Expression, operator: string, right: Expression): Expression => {
    const [a, b] = [exact(left).digits, exact(right).digits];
    const places = Math.max(a.scale, b.scale);
    const wholes = Math.max(a.precision - a.scale, b.precision - b.scale);
    const natural =
      operator === "*"
        ? { precision: a.precision + b.precision + 1, scale: a.scale + b.scale }
        : { precision: wholes + 1 + places, scale: places };
    const digits = bounded(natural);
    return {
      kind: "decimal",
      digits,
      of: (row) => {
        const [x, y] = [left.of(row), right.of(row)];
        if (typeof x !== "bigint" || typeof y !== "bigint") return null;
        const [m, n] = [rescaled(x, a.scale, places), rescaled(y, b.scale, places)];
        const units = operator === "*" ? x * y : operator === "+" ? m + n : m - n;
        const fitted = rescaled(units, natural.scale, digits.scale);
        return within(fitted, digits) ? fitted : past("ARITHMETIC_OVERFLOW");
      },
    };
  };

  /** `x IS NOT NULL AND y IS NOT NULL`, or a comparison of nothing that always holds. */
  const condition = (): ((row: Readonly<Record<string, string | null>>) => boolean) => {
    const parts: Expression[] = [];
    do {
      parts.push(expression());
      take("IS");
      take("NOT");
      take("NULL");
    } while (follows("AND"));
    return (row) => parts.every((part) => part.of(row) !== null);
  };

  const primary = (): Expression => {
    const token = take();
    if (token === "(") {
      if (follows("-")) {
        const value = exact(expression());
        take(")");
        return {
          ...value,
          of: (row) => {
            const units = value.of(row);
            return typeof units === "bigint" ? -units : null;
          },
        };
      }
      let value = expression();
      while (["+", "-", "*"].includes(peek())) value = operation(value, take(), expression());
      take(")");
      return value;
    }
    if (token.startsWith(":")) {
      const value = values[token.slice(1)];
      if (value === undefined) throw new Error(`${token} is bound to nothing.`);
      return { kind: "text", digits: NONE, of: () => value };
    }
    switch (token.toUpperCase()) {
      case "CAST":
        return cast(false);
      case "TRY_CAST":
        return cast(true);
      case "COALESCE": {
        take("(");
        const first = exact(expression());
        take(",");
        const second = expression();
        if (second.kind !== "nothing") throw new Error(`Not a choice these tests read: ${text}`);
        take(")");
        return { ...first, of: (row) => first.of(row) ?? second.of(row) };
      }
      case "ROUND": {
        take("(");
        const value = exact(expression());
        take(",");
        const scale = Number(take());
        take(")");
        const own = value.digits;
        if (scale >= own.scale) return value;
        const digits = { precision: own.precision - own.scale + 1 + scale, scale };
        return {
          kind: "decimal",
          digits,
          of: (row) => {
            const units = value.of(row);
            return typeof units === "bigint" ? rescaled(units, own.scale, scale) : null;
          },
        };
      }
      case "CASE": {
        take("WHEN");
        const holds = condition();
        take("THEN");
        const value = expression();
        take("END");
        return { ...value, of: (row) => (holds(row) ? value.of(row) : null) };
      }
      case "RAISE_ERROR": {
        take("(");
        const message = take().slice(1, -1);
        take(")");
        return {
          kind: "nothing",
          digits: NONE,
          of: () => {
            throw new Raised(`[USER_RAISED_EXCEPTION] ${message} SQLSTATE: P0001`, "P0001");
          },
        };
      }
      default: {
        // A column, by the table's name in the statement.
        take(".");
        const column = name();
        const declared = table.columns[column];
        if (declared === undefined) throw new Error(`No column ${column}.`);
        const whole = WHOLE_TYPES[declared];
        const found = /^DECIMAL\((\d+),(\d+)\)$/.exec(declared);
        if (whole === undefined && found === null) throw new Error(`No number: ${declared}.`);
        const digits =
          whole === undefined
            ? { precision: Number(found?.[1]), scale: Number(found?.[2]) }
            : { precision: whole, scale: 0 };
        return {
          kind: whole === undefined ? "decimal" : "whole",
          digits,
          of: (row) => {
            const value = row[column] ?? null;
            if (value === null) return null;
            const { units, scale } = read(value);
            const stored = rescaled(units, scale, digits.scale);
            if (scale > digits.scale || !within(stored, digits)) {
              throw new Error(`${value} is no ${declared}.`);
            }
            return stored;
          },
        };
      }
    }
  };
  const expression = (): Expression => primary();

  take("SELECT");
  const selected: { name: string; value: Expression }[] = [];
  do {
    const value = exact(expression());
    take("AS");
    selected.push({ name: name(), value });
  } while (follows(","));
  take("FROM");
  do name();
  while (follows("."));
  take("AS");
  name();
  if (follows("LIMIT")) take();
  if (peek() !== "") throw new Error(`Not a statement these tests read: ${text}`);

  try {
    return {
      columns: selected.map(({ name: column, value }) => [column, typeText(value.digits)]),
      rows: table.rows.map((row) =>
        selected.map(({ value }) => {
          const units = value.of(row);
          return typeof units === "bigint" ? write(units, value.digits.scale) : null;
        }),
      ),
    };
  } catch (error) {
    if (!(error instanceof Raised)) throw error;
    return { fails: { code: "BAD_REQUEST", message: error.message, sqlState: error.sqlState } };
  }
}
