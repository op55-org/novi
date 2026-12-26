import { isNoviError } from "@novi/core";
import type { LogLevel } from "../config.ts";

/**
 * JSON-lines logging: one object per line with `time`, `level`, `msg`, and
 * fields. Callers pass only what is safe to keep: never SQL parameters,
 * result rows, secrets, tokens, or passwords. As a second line of defence,
 * fields whose names suggest a secret are written as `[redacted]`.
 */

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line. */
  child(fields: LogFields): Logger;
}

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_KEY =
  /pass(word)?|secret|token|cookie|authori[sz]ation|api[-_]?key|credential|params|rows|^sql$/i;

/** A copy of `value` that is safe to write: secrets redacted, errors described, depth bounded. */
function sanitize(value: unknown, depth = 0): unknown {
  if (value instanceof Error) return describeError(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitize(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : sanitize(item, depth + 1);
  }
  return out;
}

/** The errors an error was caused by, outermost first, at most a few deep. */
function causes(error: unknown): object[] {
  const chain: object[] = [];
  for (let current = error; typeof current === "object" && current !== null; ) {
    chain.push(current);
    if (chain.length >= 5 || !("cause" in current)) break;
    current = current.cause;
  }
  return chain;
}

const textOf = (value: object, key: string): string | undefined => {
  const found = (value as Record<string, unknown>)[key];
  return typeof found === "string" && found !== "" ? found : undefined;
};

/** A PostgreSQL error code (SQLSTATE): five digits or capitals. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * Whether an error carries the statement it failed in, as Drizzle's does
 * (`query` and `params`): its message then holds the parameters, whatever
 * made the statement fail.
 */
const carriesStatement = (error: object): boolean => "params" in error || "query" in error;

/**
 * What a statement did, from its text: its verb and the first table it
 * names (`insert groups`). Statements are written with placeholders, so the
 * text holds no values; only these two words are kept all the same.
 */
function operationOf(query: string | undefined): string | undefined {
  if (query === undefined) return undefined;
  const verb = /^\s*(\w+)/.exec(query)?.[1]?.toLowerCase();
  if (verb === undefined) return undefined;
  const table = /\b(?:into|update|from)\s+"([\w$]+)"/i.exec(query)?.[1];
  return table === undefined ? verb : `${verb} ${table}`;
}

/** Whether an error is described by its code or its operation, and never by its words (`describeError`). */
const isCoded = (chain: readonly object[]): boolean =>
  chain.some((cause) => textOf(cause, "code") !== undefined || carriesStatement(cause));

/** The code of an error, or of the first it was caused by that has one, as a log line tells it. */
export const codeOf = (error: unknown): string | undefined =>
  causes(error)
    .map((cause) => textOf(cause, "code"))
    .find((code) => code !== undefined);

/**
 * Whether a log line would hold an error's own words: whoever logs what was
 * thrown by a part that was given secrets takes them out of those first.
 */
export const logsWords = (error: unknown): boolean => isNoviError(error) || !isCoded(causes(error));

/**
 * What a log line says about an error.
 *
 * - A `NoviError` is expected behaviour, written for people: its code and
 *   message suffice.
 * - A database error (one with a SQLSTATE anywhere in its causes, or that
 *   carries the statement it was running) keeps its SQLSTATE, the
 *   constraint, table, and column it names, and the operation, never its
 *   message, detail, or stack: Drizzle's message holds the statement's
 *   parameters, and the database's own can quote a value. A statement whose
 *   connection was lost has no SQLSTATE; it keeps the system's code where
 *   a cause has one (`ECONNRESET`).
 * - Any other error with a code (a driver's or the system's: `ECONNREFUSED`,
 *   `ER_ACCESS_DENIED_ERROR`) keeps its name and code only, since a driver's
 *   text can hold hosts, users, and parts of a connection string.
 * - Anything else is a fault in Novi, and keeps its message and stack.
 */
function describeError(error: Error): Record<string, unknown> {
  if (isNoviError(error)) return { name: error.name, code: error.code, message: error.message };
  const chain = causes(error);
  const database = chain.find((cause) => SQLSTATE.test(textOf(cause, "code") ?? ""));
  if (database !== undefined || chain.some(carriesStatement)) {
    const out: Record<string, unknown> = { name: "DatabaseError" };
    if (database !== undefined) {
      out.sqlState = textOf(database, "code");
      for (const key of ["constraint", "table", "column", "routine"]) {
        const value = textOf(database, key);
        if (value !== undefined) out[key] = value;
      }
    } else {
      const code = codeOf(error);
      if (code !== undefined) out.code = code;
    }
    const operation = operationOf(
      chain.map((cause) => textOf(cause, "query")).find((query) => query !== undefined),
    );
    if (operation !== undefined) out.operation = operation;
    return out;
  }
  const code = codeOf(error);
  if (code !== undefined) return { name: error.name, code, driverError: true };
  return {
    name: error.name,
    message: error.message,
    stack: error.stack?.split("\n").slice(0, 12).join("\n"),
  };
}

export interface LoggerOptions {
  level: LogLevel;
  /** Where lines go; standard output by default. */
  write?: (line: string) => void;
  fields?: LogFields;
  /** What every text of a line is written as: takes out what the log must not repeat. */
  hide?: (text: string) => string;
}

export function createLogger(options: LoggerOptions): Logger {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const base = options.fields ?? {};
  const emit = (level: LogLevel, message: string, fields?: LogFields) => {
    if (RANK[level] < RANK[options.level]) return;
    const line = {
      time: new Date().toISOString(),
      level,
      msg: message,
      ...(sanitize({ ...base, ...fields }) as LogFields),
    };
    const { hide } = options;
    write(
      JSON.stringify(
        line,
        hide && ((_, value: unknown) => (typeof value === "string" ? hide(value) : value)),
      ),
    );
  };
  return {
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
    child: (fields) => createLogger({ ...options, write, fields: { ...base, ...fields } }),
  };
}

/** A logger that keeps its lines in memory, for tests. */
export function memoryLogger(level: LogLevel = "debug"): Logger & { lines: LogFields[] } {
  const lines: LogFields[] = [];
  const logger = createLogger({
    level,
    write: (line) => lines.push(JSON.parse(line) as LogFields),
  });
  return Object.assign(logger, { lines });
}
