import { setImmediate as nextTurn } from "node:timers/promises";
import {
  type DuckDBAppender,
  type DuckDBConnection,
  DuckDBInstance,
  version as duckdbVersion,
} from "@duckdb/node-api";
import { NoviError } from "@novi/core";
import { messageOf } from "../../errors.ts";
import type { KeptColumn, KeptValue } from "../../keep.ts";
import { RunControl, stoppedError } from "../../run-control.ts";
import type {
  Combiner,
  CombiningDatabase,
  CombiningOptions,
  LoadColumn,
  LoadedColumn,
  LoadOptions,
  RunHandle,
  RunOptions,
  RunRequest,
  SqlParam,
} from "../../types.ts";
import { NO_HOME, streamStatement, translate } from "./driver.ts";

/**
 * Combining the inputs of a question over several data sources in DuckDB:
 * each combining step opens an in-memory database of its own with a memory
 * limit and nothing else, no files, no network, no extensions, and its
 * settings locked, loads the inputs, runs one statement, and closes it.
 *
 * Each input column is loaded as a type that holds every value exactly:
 *
 * | Kept as | Loaded as |
 * | --- | --- |
 * | Whole numbers | `BIGINT` when every value fits, `HUGEINT` otherwise; past 128 bits refused |
 * | Decimals | `DECIMAL(18, s)` or `DECIMAL(38, s)`, `s` the most digits after the point; past 38 digits refused |
 * | Doubles | `DOUBLE` |
 * | True or false | `BOOLEAN` |
 * | Days | `DATE` |
 * | Instants | `TIMESTAMPTZ` |
 * | Readings on a clock | `TIMESTAMP` |
 * | Times of day | `TIME` |
 * | Anything else | `VARCHAR` |
 *
 * Every value goes in through DuckDB's appender, never through a
 * statement's text; the only statements are the tables' definitions,
 * written from names this file checks and types it chooses, and the rest's
 * statement, compiled by the dialect.
 */

/** The tables inputs are loaded into: `i` and a number. */
const TABLE = /^i[1-9][0-9]{0,3}$/;
/** Rows loaded between two turns of the event loop, so a large input does not hold the server. */
const ROWS_A_TURN = 8192;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const INT128_MIN = -(2n ** 127n);
const INT128_MAX = 2n ** 127n - 1n;
/** The widest decimal DuckDB holds exactly, and the widest it keeps in 64 bits. */
const DECIMAL_WIDTH = 38;
const NARROW_DECIMAL = 18;

/** The combiner over DuckDB. */
export function duckdbCombiner(): Combiner {
  return {
    async version() {
      return `DuckDB ${duckdbVersion()}`;
    },
    async open(options: CombiningOptions) {
      return CombiningDuckdb.open(options);
    },
  };
}

/** How one column is loaded: its type, and how a kept value goes in. */
interface ColumnLoad {
  type: string;
  time?: LoadedColumn["time"];
  append(appender: DuckDBAppender, value: Exclude<KeptValue, null>): void;
}

const asText = (appender: DuckDBAppender, value: Exclude<KeptValue, null>) =>
  appender.appendVarchar(String(value));

/** Words for a value a column cannot hold exactly where data sources are combined. */
function notExact(label: string, what: string): NoviError {
  return new NoviError(
    "unsupported",
    `${label} has ${what}, more than Novi keeps exactly where data sources are combined. Leave it out of the question, or filter out those rows.`,
  );
}

/**
 * Words for a value of a column the combining engine could not take. They
 * name the column alone: the engine's own text, and JavaScript's, may hold
 * the value.
 */
function notLoaded(label: string): NoviError {
  return new NoviError(
    "query-failed",
    `${label} has a value that could not be loaded where data sources are combined. Leave it out of the question, or filter out the rows that hold it.`,
  );
}

/** A whole number's value, or a refusal naming its column. */
function wholeNumber(value: Exclude<KeptValue, null>, label: string): bigint {
  try {
    return BigInt(String(value));
  } catch {
    throw notLoaded(label);
  }
}

/** Whole numbers: 64 bits when every value fits, 128 otherwise. */
function integerLoad(column: KeptColumn, label: string): ColumnLoad {
  let wide = false;
  for (const value of column.values) {
    if (value === null) continue;
    const number = wholeNumber(value, label);
    if (number < INT128_MIN || number > INT128_MAX) {
      throw notExact(label, "a whole number past 128 bits");
    }
    if (number < INT64_MIN || number > INT64_MAX) wide = true;
  }
  return wide
    ? {
        type: "HUGEINT",
        append: (appender, value) => appender.appendHugeInt(wholeNumber(value, label)),
      }
    : {
        type: "BIGINT",
        append: (appender, value) => appender.appendBigInt(wholeNumber(value, label)),
      };
}

/** Decimals: as many digits after the point as the most precise value, in 64 bits where they fit. */
function decimalLoad(column: KeptColumn, label: string): ColumnLoad {
  let whole = 0;
  let scale = 0;
  for (const value of column.values) {
    if (value === null) continue;
    const [head = "", tail = ""] = String(value).replace(/^-/, "").split(".");
    whole = Math.max(whole, head.replace(/^0+/, "").length);
    scale = Math.max(scale, tail.length);
  }
  if (whole + scale > DECIMAL_WIDTH)
    throw notExact(label, `a number of more than ${DECIMAL_WIDTH} digits`);
  const width = whole + scale > NARROW_DECIMAL ? DECIMAL_WIDTH : NARROW_DECIMAL;
  return { type: `DECIMAL(${width}, ${scale})`, append: asText };
}

function columnLoad(column: KeptColumn, label: string): ColumnLoad {
  switch (column.baseType) {
    case "integer":
      return integerLoad(column, label);
    case "decimal":
      return decimalLoad(column, label);
    case "float":
      return {
        type: "DOUBLE",
        append: (appender, value) =>
          typeof value === "number" ? appender.appendDouble(value) : appender.appendNull(),
      };
    case "boolean":
      return {
        type: "BOOLEAN",
        append: (appender, value) =>
          typeof value === "boolean" ? appender.appendBoolean(value) : appender.appendNull(),
      };
    case "date":
    case "datetime": {
      const time = column.time ?? (column.baseType === "date" ? "date" : "instant");
      const type = time === "date" ? "DATE" : time === "instant" ? "TIMESTAMPTZ" : "TIMESTAMP";
      return { type, time, append: asText };
    }
    case "time":
      return { type: "TIME", append: asText };
    default:
      return { type: "VARCHAR", append: asText };
  }
}

/**
 * A step past the memory it is given, loading or combining: refused in
 * words a person can act on. It never spills: the database has no
 * directory to write to.
 */
function outOfMemory(error: unknown): NoviError | null {
  // A statement's words, and an appender's ("Failed to append: could not allocate block …").
  return /^Out of Memory Error|could not allocate block/i.test(messageOf(error))
    ? new NoviError(
        "query-too-large",
        "Combining these data sources needs more memory than Novi gives one question. Filter or summarize the largest of them in a question of its own first, then combine that.",
      )
    : null;
}

/**
 * Failures of the statement that combines, in words about combining. The
 * engine's own words (which may quote a value) stay in `databaseMessage`,
 * for whoever may read them.
 */
function combiningError(error: unknown): unknown {
  if (error instanceof NoviError) return error;
  const translated = outOfMemory(error) ?? translate(error);
  if (
    translated instanceof NoviError &&
    translated.code === "query-failed" &&
    translated.details?.databaseMessage !== undefined
  ) {
    return new NoviError(
      "query-failed",
      "The step that combines this question's data sources could not compute it. Check its custom columns and filters, or ask someone who may write SQL on each of its data sources to see the error.",
      { details: translated.details },
    );
  }
  return translated;
}

class CombiningDuckdb implements CombiningDatabase {
  readonly #instance: DuckDBInstance;
  readonly #connection: DuckDBConnection;
  /** Whether a statement holds the connection; closing then waits for it to end. */
  #running = false;
  #closed = false;
  #shut = false;

  private constructor(instance: DuckDBInstance, connection: DuckDBConnection) {
    this.#instance = instance;
    this.#connection = connection;
  }

  static async open(options: CombiningOptions): Promise<CombiningDuckdb> {
    const megabytes = Math.max(1, Math.floor(options.memoryBytes / 1_048_576));
    const instance = await DuckDBInstance.create(":memory:", {
      autoinstall_known_extensions: "false",
      autoload_known_extensions: "false",
      allow_community_extensions: "false",
      allow_unsigned_extensions: "false",
      // No disk to spill to: a step that needs more memory fails.
      temp_directory: "",
      memory_limit: `${megabytes}MiB`,
      threads: String(Math.max(1, Math.floor(options.threads))),
      home_directory: NO_HOME,
      secret_directory: `${NO_HOME}/secrets`,
      allow_persistent_secrets: "false",
    });
    let connection: DuckDBConnection | null = null;
    try {
      connection = await instance.connect();
      await connection.run("SET GLOBAL TimeZone = 'UTC'");
      await connection.run("SET GLOBAL enable_external_access = false");
      await connection.run("SET GLOBAL lock_configuration = true");
      return new CombiningDuckdb(instance, connection);
    } catch (error) {
      connection?.closeSync();
      instance.closeSync();
      throw new NoviError(
        "unavailable",
        `Novi could not prepare to combine data sources: ${messageOf(error).split("\n")[0]}`,
      );
    }
  }

  async load(
    table: string,
    columns: readonly LoadColumn[],
    rowCount: number,
    options: LoadOptions,
  ): Promise<LoadedColumn[]> {
    if (
      this.#closed ||
      !TABLE.test(table) ||
      columns.some((entry) => entry.column.values.length !== rowCount)
    ) {
      throw new NoviError(
        "internal",
        "An input of a question over several data sources was loaded out of order.",
      );
    }
    const loads = columns.map((entry) => columnLoad(entry.column, entry.label));
    const definitions = loads.map((load, index) => `c${index} ${load.type}`);
    if (options.position) definitions.push(`c${loads.length} BIGINT`);
    await this.#connection.run(`CREATE TABLE ${table} (${definitions.join(", ")})`);
    const appender = await this.#connection.createAppender(table);
    // The column being appended, for the words of a failure.
    let at = -1;
    try {
      for (let row = 0; row < rowCount; row++) {
        if (row % ROWS_A_TURN === 0 && row > 0) {
          await nextTurn();
          if (options.signal?.aborted) throw stoppedError("cancelled");
          if (this.#closed) throw stoppedError("cancelled");
        }
        for (let index = 0; index < loads.length; index++) {
          at = index;
          const value = columns[index]?.column.values[row] ?? null;
          if (value === null) appender.appendNull();
          else loads[index]?.append(appender, value);
        }
        at = -1;
        if (options.position) appender.appendBigInt(BigInt(row + 1));
        appender.endRow();
      }
      appender.flushSync();
    } catch (error) {
      if (error instanceof NoviError) throw error;
      const tooLarge = outOfMemory(error);
      if (tooLarge !== null) throw tooLarge;
      throw notLoaded(columns[at]?.label ?? "A column of an input");
    } finally {
      try {
        appender.closeSync();
      } catch {
        // An appender whose append failed has nothing left to write.
      }
    }
    const loaded: LoadedColumn[] = loads.map((load) => ({
      databaseType: load.type,
      ...(load.time !== undefined ? { time: load.time } : {}),
    }));
    if (options.position) loaded.push({ databaseType: "BIGINT" });
    return loaded;
  }

  async run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (
      request.kind !== "sql" ||
      typeof request.text !== "string" ||
      !Array.isArray(request.params) ||
      this.#closed ||
      this.#running
    ) {
      throw new NoviError("internal", "A combining step runs one SQL statement.");
    }
    const control = new RunControl(options);
    this.#running = true;
    try {
      // Its own connection, which nothing waits for, with the run's first room.
      await control.leased(
        async () => this.#connection,
        () => undefined,
      );
    } catch (error) {
      this.#running = false;
      control.dispose();
      throw control.settle(combiningError(error));
    }
    return streamStatement(
      this.#connection,
      request.text,
      request.params as SqlParam[],
      control,
      options,
      () => {
        this.#running = false;
        if (this.#closed) this.#shutDown();
      },
      combiningError,
    );
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    // A statement still running is stopped, and the database closed once it has ended.
    if (this.#running) this.#connection.interrupt();
    else this.#shutDown();
  }

  #shutDown(): void {
    if (this.#shut) return;
    this.#shut = true;
    this.#connection.closeSync();
    this.#instance.closeSync();
  }
}
