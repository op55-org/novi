import { DatabaseSync, type StatementColumnMetadata } from "node:sqlite";
import { NoviError, SQL_LANGUAGE, SQLITE_FUNCTIONS } from "@novi/core/engine";
import { ByteMeter, isOversize } from "../../batch-bytes.ts";
import { errorField, notReadOnly, queryFailed, strayValue, unavailable } from "../../errors.ts";
import { serveDriver } from "../../host/serve.ts";
import { BatchStream, COMPLETE, RunControl, stoppedError } from "../../run-control.ts";
import type {
  ConnectContext,
  Connection,
  DriverValue,
  IntrospectedTable,
  RunColumn,
  SqlParam,
} from "../../types.ts";
import { columnCollations } from "../column-collations.ts";
import { readSettings } from "./driver.ts";
import { checkSqliteStatement, wholeText } from "./statement.ts";
import { declaresKind, heldType, saysNothing, sqliteColumnType } from "./types.ts";

const BATCH_SIZE = 2000;
const BUSY_TIMEOUT_MS = 5000;
/** Tables described per page of `introspect`. */
const PAGE_SIZE = 100;
/** Rows of a table read for what its columns hold, where their declared types do not say. */
const HELD_ROWS = 10_000;

export default serveDriver(() => ({
  async connect(config, context) {
    const { path } = readSettings(config, context);
    // Recheck symlinks at every open, including after a restart.
    const real = await context.resolveFile(path);
    try {
      return open(real, context);
    } catch (error) {
      const failure = translate(error);
      if (failure instanceof NoviError && failure.code !== "query-failed") throw failure;
      throw unavailable("Novi could not open the SQLite file. Check that it is a SQLite database.");
    }
  },
}));

const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

function translate(error: unknown): unknown {
  if (error instanceof NoviError) return error;
  const nativeType = errorField(error, "nativeType");
  const nativeSource = errorField(error, "nativeSource");
  const nativeColumn = errorField(error, "nativeColumn");
  if (
    typeof nativeType === "string" &&
    typeof nativeSource === "number" &&
    typeof nativeColumn === "number"
  ) {
    return new NoviError("invalid-query", "The kind of a SQL column changed.", {
      details: { nativeType, nativeSource, nativeColumn },
    });
  }
  const code = errorField(error, "errcode");
  if (error instanceof Error && typeof code === "number") {
    // https://www.sqlite.org/rescode.html, primary codes.
    switch (code & 0xff) {
      case 8:
        return notReadOnly();
      case 5:
      case 6:
        return unavailable(
          "The SQLite file is locked by a program that is writing to it. Try again in a moment.",
        );
      case 11:
        return unavailable(
          "The SQLite file is damaged. Check the file, or restore it from a backup.",
        );
      case 26:
        return unavailable("The file is not a SQLite database. Check the path.");
      case 14:
        return unavailable(
          "Novi could not open the SQLite file. Check the path and the file's permissions.",
        );
      default:
        return queryFailed(error.message, { code });
    }
  }
  return queryFailed(error instanceof Error ? error.message : String(error));
}

/**
 * Parameters as SQLite binds them: booleans as 1 and 0, and whole numbers
 * (`kinds[i]` of `integer`) as BigInts, which SQLite holds as integers; a
 * JavaScript number is bound as a double, and arithmetic with a double
 * leaves whole numbers.
 */
function bindable(
  params: readonly SqlParam[],
  kinds: readonly unknown[] = [],
): (string | number | bigint | null)[] {
  return params.map((param, index) => {
    if (typeof param === "boolean") return param ? 1 : 0;
    if (kinds[index] === "integer" && typeof param === "number" && Number.isSafeInteger(param)) {
      return BigInt(param);
    }
    return param;
  });
}

/** What the values of a column are: text where any is. */
type Held = "text" | "number" | "binary" | "nothing";
/** Of one listing: what the columns of each table hold, read once however many views show them. */
type HeldByTable = Map<string, Map<string, Held>>;

/** What SQLite describes of one table or view. */
interface Table {
  name: string;
  kind: "table" | "view" | "virtual";
  rowEstimate: number | null;
  columns: {
    name: string;
    declaredType: string;
    notNull: boolean;
    /** Its place in the primary key from 1, or 0. */
    primaryKey: number;
    /** What it was found to hold, where its declared type does not say. */
    held: Held | undefined;
  }[];
  foreignKeys: { column: string; table: string; references: string | null }[];
}

function open(path: string, context: ConnectContext): Connection {
  const functions = SQLITE_FUNCTIONS;
  const db = new DatabaseSync(path, {
    readOnly: true,
    allowExtension: false,
    enableForeignKeyConstraints: false,
    timeout: BUSY_TIMEOUT_MS,
    readBigInts: true,
    returnArrays: true,
  });
  // Belt and braces with the read-only open: no writes even to the
  // temporary schema, and no functions with side effects from the
  // file's own views and triggers.
  db.exec("PRAGMA query_only = ON");
  db.exec("PRAGMA trusted_schema = OFF");
  // Called by statements only, never from the file's own views or
  // triggers. Integers arrive as BigInts, so none loses digits.
  const options = { deterministic: true, directOnly: true, useBigIntArguments: true };
  for (const name of context.session.functions ?? []) {
    const scalar = Object.hasOwn(functions.scalar, name) ? functions.scalar[name] : undefined;
    const aggregate = Object.hasOwn(functions.aggregate, name)
      ? functions.aggregate[name]
      : undefined;
    if (scalar !== undefined) db.function(name, options, scalar as never);
    else if (aggregate !== undefined) {
      db.aggregate(name, { ...options, ...aggregate } as never);
    } else throw new Error(`Novi has no SQLite function named ${name}.`);
  }
  const all = (sql: string, ...params: (string | number)[]): unknown[][] =>
    db.prepare(sql).all(...params) as unknown as unknown[][];

  /**
   * What the columns of a table hold whose declared types say nothing of
   * their values, from its first `HELD_ROWS` rows. A blank cell, which an
   * import leaves in a column of numbers too, tells nothing. A table that
   * cannot be read (a generated column calls a function Novi does not have)
   * tells nothing either: its listing does not depend on its rows.
   */
  const heldIn = (table: string, known: HeldByTable): Map<string, Held> => {
    const prior = known.get(table);
    if (prior) return prior;
    const names = all("SELECT name, type FROM pragma_table_xinfo(?)", table)
      .filter((column) => saysNothing(String(column[1] ?? "")))
      .map((column) => String(column[0]));
    let found: unknown[] | undefined;
    if (names.length > 0) {
      const columns = names.map(quoteName);
      const kinds = columns.map(
        (column) => `max(CASE typeof(${column}) WHEN 'null' THEN 0 WHEN 'blob' THEN 1
          WHEN 'text' THEN CASE WHEN trim(substr(${column}, 1, 100)) = '' THEN 0 ELSE 3 END ELSE 2 END)`,
      );
      try {
        [found] = all(
          `SELECT ${kinds.join(", ")} FROM (SELECT ${columns.join(", ")} FROM ${quoteName(table)} LIMIT ${HELD_ROWS})`,
        );
      } catch {
        found = undefined;
      }
    }
    const held = new Map(
      names.map((name, index): [string, Held] => [
        name,
        (["nothing", "binary", "number", "text"] as const)[Number(found?.[index] ?? 0)] ??
          "nothing",
      ]),
    );
    known.set(table, held);
    return held;
  };

  /**
   * The same of a view's columns that show a table's as they are. A view is
   * never read: it can compute anything. SQLite traces a UNION's column to
   * its first SELECT. One it traces to no table, or of a view it cannot
   * prepare here, keeps the type its declaration gives.
   */
  const heldThrough = (view: string, known: HeldByTable): Map<string, Held> => {
    const held = new Map<string, Held>();
    let shown: StatementColumnMetadata[];
    try {
      shown = db.prepare(`SELECT * FROM ${quoteName(view)} LIMIT 0`).columns();
    } catch {
      return held;
    }
    for (const { name, table, column } of shown) {
      const kind = table && column ? heldIn(table, known).get(column) : undefined;
      if (kind) held.set(name, kind);
    }
    return held;
  };

  /**
   * A table or view the listing gave, with its kind: looked up by name alone,
   * so describing one costs the same however many the file holds. Null when
   * it is gone since it was listed.
   */
  const describeTable = (
    name: string,
    type: string,
    estimates: Map<string, number>,
    known: HeldByTable,
  ): Table | null => {
    if (type !== "table" && type !== "view" && type !== "virtual") return null;
    const columnsOf = all(
      'SELECT name, type, "notnull", pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
      name,
    );
    if (columnsOf.length === 0) return null;
    const asks = columnsOf.some((column) => saysNothing(String(column[1] ?? "")));
    const held =
      !asks || type === "virtual"
        ? undefined
        : type === "view"
          ? heldThrough(name, known)
          : heldIn(name, known);
    const keys = all(
      'SELECT id, seq, "table", "from", "to" FROM pragma_foreign_key_list(?) ORDER BY id, seq',
      name,
    );
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(String(key[0]), (counts.get(String(key[0])) ?? 0) + 1);
    const foreignKeys: Table["foreignKeys"] = [];
    for (const key of keys) {
      // A key over several columns does not fit the one-column shape; leave it out.
      if (counts.get(String(key[0])) !== 1) continue;
      const target = String(key[2]);
      let references = key[4] === null ? null : String(key[4]);
      if (references === null) {
        const primary = all("SELECT name FROM pragma_table_info(?) WHERE pk > 0", target);
        references = primary.length === 1 ? String(primary[0]?.[0]) : null;
      }
      foreignKeys.push({ column: String(key[3]), table: target, references });
    }
    return {
      name,
      kind: type,
      rowEstimate: estimates.get(name) ?? null,
      columns: columnsOf
        // Hidden columns of virtual tables are not part of what people read.
        .filter((column) => Number(column[4]) !== 1)
        .map((column) => ({
          name: String(column[0]),
          declaredType: String(column[1] ?? ""),
          notNull: Number(column[2]) === 1,
          primaryKey: Number(column[3]),
          held: held?.get(String(column[0])),
        })),
      foreignKeys,
    };
  };

  /** Row counts from `sqlite_stat1`, which ANALYZE writes; none without it. Never a scan. */
  const rowEstimates = (): Map<string, number> => {
    const estimates = new Map<string, number>();
    const hasStats = all("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").length > 0;
    if (!hasStats) return estimates;
    for (const [table, stat] of all("SELECT tbl, stat FROM sqlite_stat1")) {
      const count = Number.parseInt(String(stat ?? ""), 10);
      if (Number.isFinite(count)) {
        estimates.set(String(table), Math.max(count, estimates.get(String(table)) ?? 0));
      }
    }
    return estimates;
  };

  // Reading the schema fails at once for a file that is not a database.
  all("SELECT count(*) FROM sqlite_schema");
  // A view made entirely of expressions (for example a recursive CTE)
  // can run without opening a table. SQLite can then keep compiling its
  // cached definition after a replacement. Force its schema check first.
  const checkSchema = db.prepare("SELECT 1 FROM sqlite_schema LIMIT 0");
  const schemaVersion = db.prepare("PRAGMA schema_version");
  const version = String(all("SELECT sqlite_version()")[0]?.[0] ?? "");

  return {
    async test() {
      return { version: `SQLite ${version}` };
    },
    async *introspect({ after, signal } = {}) {
      try {
        const listed =
          "SELECT t.name, t.type, s.sql, v.schema_version FROM pragma_table_list AS t CROSS JOIN pragma_schema_version AS v LEFT JOIN sqlite_schema AS s ON s.name = t.name AND s.type = 'table' WHERE t.schema = 'main' AND t.type IN ('table', 'view', 'virtual') AND t.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";
        const tables = (
          after === undefined
            ? all(`${listed} ORDER BY t.name`)
            : all(`${listed} AND t.name > ? ORDER BY t.name`, after.name)
        ).map((row) => ({
          name: String(row[0]),
          kind: String(row[1]),
          ddl: row[2],
          revision: String(row[3]),
        }));

        const estimates = rowEstimates();
        const known: HeldByTable = new Map();
        let page: IntrospectedTable[] = [];
        for (const { name, kind, ddl, revision } of tables) {
          if (signal?.aborted) throw stoppedError("cancelled");
          const table = describeTable(name, kind, estimates, known);
          if (table) page.push(introspected(table, ddl, revision));
          if (page.length === PAGE_SIZE) {
            yield page;
            page = [];
          }
        }
        if (page.length) yield page;
      } catch (error) {
        throw translate(error);
      }
    },
    async run(request, options) {
      if (
        request.kind !== "sql" ||
        typeof request.text !== "string" ||
        !Array.isArray(request.params)
      ) {
        throw new NoviError("unsupported", "SQLite runs SQL statements only.");
      }
      const text = request.text;
      const params = bindable(
        request.params as SqlParam[],
        Array.isArray(request.kinds) ? request.kinds : [],
      );
      const select = checkSqliteStatement(text, context.syntax(SQL_LANGUAGE));
      const check = request.byHand === true ? checkNumbers : () => undefined;

      const meter = new ByteMeter(options.maxBytes, options.maxRowBytes);
      try {
        checkSchema.get();
        const revision = schemaVersion.get()?.[0];
        if (
          Array.isArray(request.groupingRevisions) &&
          request.groupingRevisions.some((expected) => expected !== String(revision))
        )
          throw new NoviError(
            "conflict",
            "The SQLite schema changed. Sync the data source before matching grouped values.",
          );
        const original = db.prepare(text);
        const metadata = original.columns();
        const statement =
          select === null ? original : db.prepare(wholeText(select, metadata.length));
        const cursor = statement.iterate(...params);
        // Stepping again after SQLITE_DONE would run the statement again.
        let done = false;
        const read = () => {
          const rows: DriverValue[][] = [];
          meter.begin();
          while (!done && rows.length < BATCH_SIZE) {
            const step = cursor.next();
            if (step.done) {
              done = true;
              break;
            }
            // returnArrays is set on the database. Binary contents never leave this process.
            const row = step.value as unknown as DriverValue[];
            for (let i = 0; i < row.length; i++) {
              const value = row[i];
              if (select !== null && typeof value === "string") {
                const decoded: unknown = JSON.parse(value);
                if (typeof decoded !== "string")
                  throw queryFailed("SQLite returned unreadable text.");
                row[i] = decoded;
              } else if (value instanceof Uint8Array) row[i] = { byteLength: value.byteLength };
            }
            rows.push(row);
            if (!meter.add(row)) break;
          }
          return rows;
        };
        // A scalar can throw before the stream owns the cursor. SQLite
        // keeps the read snapshot until the iterator has been reset.
        let first: DriverValue[][];
        let columns: RunColumn[];
        try {
          first = read();
          // A reprepare between the two prepares or on the first step can
          // change what the original labels and types describe.
          if (schemaVersion.get()?.[0] !== revision)
            throw new NoviError(
              "conflict",
              "The SQLite file’s tables changed. Run the question again.",
            );
          columns = resultColumns(metadata);
          check(columns, first);
        } catch (error) {
          cursor.return?.();
          throw error;
        }
        const batches = new BatchStream(
          {
            async read() {
              const rows = read();
              check(columns, rows);
              return rows.length ? rows : COMPLETE;
            },
            async release() {
              cursor.return?.();
            },
            translate,
          },
          new RunControl(options),
          first,
        );
        // A batch is read from SQLite when it is asked for.
        return { columns, batches, engineId: null, readAhead: () => ({ rows: 0, bytes: 0 }) };
      } catch (error) {
        throw translate(error);
      }
    },
    async close() {
      db.close();
    },
  };
}

// A compound SELECT can even return text under a declared integer
// name. Check the same values before either collector or file writer sees them.
function checkNumbers(columns: RunColumn[], rows: DriverValue[][]) {
  // A byte cut can leave actual values in the other cells of the last
  // row. None of that row is part of the answer.
  const end = rows.length - (rows.at(-1)?.some(isOversize) ? 1 : 0);
  for (const [index, column] of columns.entries()) {
    const type = column.baseType;
    if (type !== "integer" && type !== "float" && type !== "decimal") continue;
    const expected = type === "decimal" ? "float" : type;
    for (let i = 0; i < end; i++) {
      const value = rows[i]?.[index] ?? null;
      const found = SQLITE_FUNCTIONS.mismatch(value, expected);
      if (found !== null)
        throw strayValue({ column: index, label: column.name, declared: type, found });
    }
  }
}

// The first batch can end anywhere. Only a declaration is a promise
// that a later batch must keep, and a type name that says nothing of the
// values is none.
function resultColumns(metadata: StatementColumnMetadata[]): RunColumn[] {
  return metadata.map(({ name, type }) =>
    type !== null && declaresKind(type)
      ? { name, databaseType: type, baseType: sqliteColumnType(type).baseType }
      : { name, databaseType: "", baseType: "unknown", inferFromValues: true },
  );
}

function introspected(table: Table, ddl: unknown, revision: string): IntrospectedTable {
  const collations = columnCollations(ddl, { markStartsSpace: true, lastCollationWins: true });
  // SQLite lets a table's primary key hold missing values, several of them, unless each of
  // its columns is declared NOT NULL (as a table without row ids has them); one column
  // declared INTEGER is the row's id itself, which is never missing.
  const key = table.columns.filter((column) => column.primaryKey > 0);
  const rowId = key.length === 1 && /^integer$/i.test(key[0]?.declaredType.trim() ?? "");
  const enforced = key.length > 0 && (rowId || key.every((column) => column.notNull));
  return {
    schema: null,
    name: table.name,
    kind: table.kind === "view" ? "view" : table.kind === "virtual" ? "external" : "table",
    description: null,
    rowEstimate: table.rowEstimate,
    columns: table.columns.map((column, position) => {
      const type = heldType(column.held) ?? sqliteColumnType(column.declaredType);
      const order = collations.get(column.name);
      return {
        name: column.name,
        databaseType: column.declaredType,
        // Values show the type of a held column; the catalog proves nothing of it.
        ...(type.baseType === "string" &&
        column.held === undefined &&
        (order === null || (order !== undefined && /^binary$/i.test(order)))
          ? { exactGrouping: revision }
          : {}),
        baseType: type.baseType,
        ...(column.held === "nothing" ? { typeAssumed: true as const } : {}),
        temporalStorage: type.temporalStorage,
        nullable: !column.notNull && !(rowId && column.primaryKey > 0),
        primaryKey: column.primaryKey > 0 && enforced,
        declaredPrimaryKey: column.primaryKey > 0 && !enforced,
        position,
        description: null,
      };
    }),
    foreignKeys: table.foreignKeys.flatMap((key) =>
      key.references === null
        ? []
        : [
            {
              column: key.column,
              references: { schema: null, table: key.table, column: key.references },
              // SQLite checks keys only on connections that turn the check on.
              enforced: false,
            },
          ],
    ),
    partitionKey: [],
    sortKey: [],
  };
}
