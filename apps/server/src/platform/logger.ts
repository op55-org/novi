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

/**
 * What a log line says about an error. A `NoviError` is expected behaviour,
 * so its code and message suffice; anything else keeps its stack.
 */
function describeError(error: Error): Record<string, unknown> {
  if (isNoviError(error)) return { name: error.name, code: error.code, message: error.message };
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
    write(JSON.stringify(line));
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
