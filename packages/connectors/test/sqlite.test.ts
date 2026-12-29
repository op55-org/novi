import { channel } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { BATCH_BYTES, collect, type StopOutcome, sqliteDriver } from "../src/index.ts";
import { ALL_FUNCTIONS, context, path, root } from "./engines/sqlite.ts";
import { contextFor } from "./support/languages.ts";
import { TEST_RUN } from "./support/run-id.ts";
import { valueAt } from "./support/values.ts";

const limits = { maxRows: 100, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };

describe("SQLite specifics", () => {
  const run = async (text: string, params: (string | number | boolean | null)[] = []) => {
    const connection = await sqliteDriver().connect({ path }, context);
    try {
      return await collect(
        await connection.run(
          { kind: "sql", text, params },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
    } finally {
      await connection.close();
    }
  };

  it("only trusts catalog definitions whose stored codes really group separately", async () => {
    const dir = mkdtempSync(join(root, "orders-"));
    const file = join(dir, "collations.sqlite");
    const writer = new DatabaseSync(file);
    const tableNames: string[] = [];
    const create = (definition: string, into = "a", alter?: string) => {
      const name = `sample_${tableNames.length}`;
      const table = `"${name}"`;
      writer.exec(`CREATE TABLE ${table} (${definition})`);
      if (alter) writer.exec(`ALTER TABLE ${table} ${alter}`);
      const insert = writer.prepare(`INSERT INTO ${table} ("${into}") VALUES(?)`);
      for (const code of ["A", "a", "a "]) insert.run(code);
      tableNames.push(name);
    };
    try {
      create("a TEXT");
      create("a TEXT COLLATE BINARY");
      create("a TEXT COLLATE RTRIM");
      for (const sep of [" ", " \uFEFF", "\uFEFF", "\u00a0", "\f", "/**/", "-- COLLATE BINARY\n"]) {
        create(`a TEXT${sep}COLLATE NOCASE`);
        create(`a TEXT COLLATE${sep}NOCASE`);
      }
      for (const definition of [
        "\uFEFFa TEXT COLLATE NOCASE",
        "a TEXT/**/\uFEFFCOLLATE NOCASE",
        "a VARCHAR(10)\uFEFFCOLLATE NOCASE",
        "a TEXT DEFAULT 'x'\uFEFFCOLLATE NOCASE",
        "a TEXT COLLATE BINARY \uFEFFCOLLATE NOCASE",
        "a TEXT DEFAULT 'x COLLATE BINARY' COLLATE NOCASE",
        'a TEXT CONSTRAINT "COLLATE BINARY" NOT NULL COLLATE NOCASE',
        'a "TEXT COLLATE BINARY" COLLATE NOCASE',
        '"a" TEXT COLLATE "NOCASE"',
        "[a] TEXT COLLATE [NOCASE]",
        "`a` TEXT COLLATE `NOCASE`",
        "a TEXT COLLATE BINARY COLLATE NOCASE",
        "a TEXT COLLATE NOCASE COLLATE BINARY",
        "a TEXT CHECK (a <> ')') COLLATE NOCASE",
        "a TEXT CHECK (a <> '(') COLLATE NOCASE",
        "a TEXT CHECK (a COLLATE BINARY <> 'x') COLLATE NOCASE",
        "a TEXT COLLATE NOCASE, UNIQUE(a COLLATE BINARY)",
        "a TEXT COLLATE NOCASE, CONSTRAINT a CHECK(1)",
        '"collate" TEXT, a TEXT COLLATE NOCASE',
        '"x, a TEXT" TEXT, a TEXT COLLATE NOCASE',
        '"a"" TEXT, a" TEXT COLLATE BINARY, a TEXT COLLATE NOCASE',
      ])
        create(definition);
      create("b TEXT", "a", "ADD COLUMN a TEXT COLLATE NOCASE");
      create("b TEXT COLLATE NOCASE", "a", "RENAME COLUMN b TO a");
      create("b TEXT, a TEXT COLLATE NOCASE", "a", "DROP COLUMN b");
      create("b TEXT, a TEXT AS (b) VIRTUAL COLLATE NOCASE", "b");
      create("b TEXT, a TEXT AS (b COLLATE NOCASE)", "b");
      writer.exec(`CREATE VIEW derived AS SELECT a COLLATE NOCASE AS a FROM sample_0;
        CREATE TABLE copied AS SELECT a FROM derived;
        CREATE TABLE "odd (,)" (a TEXT COLLATE NOCASE) STRICT;
        INSERT INTO "odd (,)" SELECT a FROM sample_0;`);
      tableNames.push("derived", "copied", "odd (,)");
    } finally {
      writer.close();
    }
    const db = new DatabaseSync(file, { readOnly: true });
    const connection = await sqliteDriver().connect({ path: file }, context);
    try {
      const grouping = new Map<string, boolean>();
      for await (const page of connection.introspect())
        for (const table of page)
          grouping.set(table.name, !!table.columns.find((c) => c.name === "a")?.exactGrouping);
      for (const name of tableNames) {
        const statement = db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(name);
        const groups = db.prepare(`SELECT count(*) FROM "${name}" GROUP BY a`).all().length;
        const label = String(statement?.sql);
        expect(grouping.has(name), label).toBe(true);
        if (groups !== 3) expect.soft(grouping.get(name), label).toBe(false);
        if (groups === 3 && !label.includes(" AS ("))
          expect.soft(grouping.get(name), label).toBe(true);
      }
    } finally {
      await connection.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sees replaced views after a failed check and after a successful read without tables", async () => {
    const dir = mkdtempSync(join(root, "checked-"));
    const file = join(dir, "orders.sqlite");
    const writer = new DatabaseSync(file);
    writer.exec("PRAGMA journal_mode=WAL; CREATE VIEW activity AS SELECT '0008' AS orders");
    const connection = await sqliteDriver().connect({ path: file, maxConnections: 1 }, context);
    const read = async () =>
      collect(
        await connection.run(
          {
            kind: "sql",
            text: "SELECT sum(novi_checked(orders, ?, 0, 0)) FROM activity",
            params: ["integer"],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
    try {
      await expect(read()).rejects.toMatchObject({
        code: "invalid-query",
        details: { nativeType: "string" },
      });
      writer.exec("DROP VIEW activity; CREATE VIEW activity AS SELECT 300 AS orders");
      expect(valueAt((await read()).columns[0]?.data ?? [], 0)).toBe(300);
      // This view never opens a table, even when stepped to completion.
      for (const [last, sum] of [
        [3, 6],
        [6, 21],
        [9, 45],
      ] as const) {
        writer.exec(`DROP VIEW activity; CREATE VIEW activity AS
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${last})
          SELECT i AS orders FROM n`);
        expect(valueAt((await read()).columns[0]?.data ?? [], 0)).toBe(sum);
      }
    } finally {
      await connection.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a value that is not of its column's type in a person's own SQL alone", async () => {
    const dir = mkdtempSync(join(root, "stray-"));
    const file = join(dir, "visits.sqlite");
    const writer = new DatabaseSync(file);
    writer.exec("CREATE TABLE visits (id INTEGER, due INTEGER); INSERT INTO visits VALUES (1, 5)");
    const connection = await sqliteDriver().connect({ path: file, maxConnections: 1 }, context);
    const read = async (by: { byHand?: true } = {}) =>
      collect(
        await connection.run(
          { kind: "sql", text: "SELECT id, due FROM visits", params: [], ...by },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
    try {
      for (const [value, found, compiled] of [
        ["5", null, { data: [5] }],
        ["'7 units'", "string", { data: [null], lossy: true, unread: true }],
        ["''", "string", { data: [null], lossy: true, unread: true }],
        ["x'07'", "binary", { data: [null], lossy: true, unread: true }],
        ["9.99", "float", { data: [9.99] }],
        ["9e999", "float", { data: [null], nonFinite: true }],
      ] as const) {
        writer.exec(`UPDATE visits SET due = ${value}`);
        const column = (await read()).columns[1];
        expect(column, value).toEqual({
          name: "due",
          databaseType: "INTEGER",
          baseType: "integer",
          encoding: "f64",
          ...compiled,
        });
        if (found === null) {
          expect((await read({ byHand: true })).columns[1]?.data).toEqual([5]);
          continue;
        }
        await expect(read({ byHand: true }), value).rejects.toMatchObject({
          code: "invalid-query",
          message: "Column 2 of the answer holds a value that is not of its type.",
          details: { strayValue: { column: 1, label: "due", declared: "integer", found } },
        });
      }
    } finally {
      await connection.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("types a column by its values where its declared type says nothing of them", async () => {
    const dir = mkdtempSync(join(root, "declared-"));
    const file = join(dir, "things.sqlite");
    const writer = new DatabaseSync(file);
    const connection = await sqliteDriver().connect({ path: file, maxConnections: 1 }, context);
    let made = 0;
    const values = async (declared: string, value: string) => {
      const table = `things_${made++}`;
      writer.exec(
        `CREATE TABLE ${table} (thing ${declared}); INSERT INTO ${table} VALUES (${value})`,
      );
      const { columns } = await collect(
        await connection.run(
          { kind: "sql", text: `SELECT thing FROM ${table}`, params: [], byHand: true },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
      const [column] = columns;
      return [column?.databaseType, column?.baseType, valueAt(column?.data ?? [], 0)];
    };
    try {
      for (const declared of ["UUID", "STRING", "DATETIME2", "POINT", "INTERVAL", "INT4RANGE"]) {
        expect(await values(declared, "'a-1'"), declared).toEqual(["", "string", "a-1"]);
        expect(await values(declared, "7"), declared).toEqual(["", "integer", 7]);
      }
      for (const [declared, baseType] of [
        ["INT", "integer"],
        ["INTEGER(11)", "integer"],
        ["UNSIGNED BIG INT", "integer"],
        ["int8", "integer"],
        ["DECIMAL(12, 2)", "decimal"],
        ["NUMERIC", "decimal"],
        ["NUMBER(10)", "decimal"],
        ["DOUBLE PRECISION", "float"],
      ] as const) {
        expect(await values(declared, "7"), declared).toEqual([declared, baseType, 7]);
        await expect(values(declared, "'a-1'"), declared).rejects.toThrow("not of its type");
      }
    } finally {
      await connection.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists a table without reading its rows, and says which declared types tell nothing", async () => {
    const dir = mkdtempSync(join(root, "assumed-"));
    const file = join(dir, "things.sqlite");
    const writer = new DatabaseSync(file);
    // A generated column of SQLite's own function fails for any row that is read.
    writer.exec(`CREATE TABLE things (id UUID, "a ""name""" STRING, price EURO, spot POINT, due INTEGER,
        cost MONEY, plain, note TEXT, doc TEXT);
      INSERT INTO things (id, doc) VALUES ('a-1', 'not JSON');
      ALTER TABLE things ADD COLUMN bad STRING AS (json_extract(doc, '$.a')) VIRTUAL;
      CREATE VIEW shown AS SELECT id AS label, price, price * 2 AS twice FROM things;
      CREATE TABLE kept (b STRING, a INTEGER, n TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID;
      CREATE VIRTUAL TABLE found USING fts5(words)`);
    writer.close();
    const connection = await sqliteDriver().connect({ path: file, maxConnections: 1 }, context);
    try {
      const listed: Record<string, unknown> = {};
      const sorted: Record<string, string[]> = {};
      for await (const page of connection.introspect())
        for (const { name, columns, sortKey } of page) {
          sorted[name] = sortKey;
          listed[name] = Object.fromEntries(
            columns.map((column) => [
              column.name,
              `${column.baseType}${column.typeAssumed ? ", assumed" : ""}`,
            ]),
          );
        }
      expect(listed).toMatchObject({
        things: {
          id: "decimal, assumed",
          'a "name"': "decimal, assumed",
          price: "decimal, assumed",
          spot: "integer, assumed",
          due: "integer",
          cost: "decimal",
          plain: "unknown",
          note: "string",
          bad: "decimal, assumed",
        },
        shown: { label: "decimal, assumed", price: "decimal, assumed", twice: "unknown" },
        kept: { b: "decimal, assumed", a: "integer", n: "string" },
        found: { words: "unknown" },
      });
      expect(sorted).toMatchObject({ things: [], shown: [], kept: ["a", "b"] });
    } finally {
      await connection.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("types expressions from their values", async () => {
    const result = await run(
      "SELECT count(*) AS n, avg(total) AS mean, 'x' || 1 AS text, NULL AS missing FROM orders",
    );
    expect(result.columns.map((column) => column.baseType)).toEqual([
      "integer",
      "float",
      "string",
      "unknown",
    ]);
    expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(3);
  });

  it.each([
    [1, "0.5"],
    [2000, "0.5"],
    [2001, "0.5"],
    [5, "'n/a'"],
    [2001, "'n/a'"],
  ] as const)("infers over retained values with row %i holding %s", async (at, literal) => {
    const connection = await sqliteDriver().connect({ path }, context);
    try {
      for (const cut of [false, true]) {
        const maxBytes = cut ? 48 : limits.maxBytes;
        const count = cut ? 6 : 2001;
        const row = Math.min(at, count);
        const text = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count})
          SELECT CASE WHEN i=${row} THEN ${literal} ELSE 1 END AS total FROM n
          ${cut ? "UNION ALL SELECT printf('%100s','x')" : ""}`;
        const result = await collect(
          await connection.run(
            { kind: "sql", text, params: [] },
            { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 20000, maxBytes },
          ),
          { ...limits, maxRows: 3000, maxBytes },
        );
        expect(result.rowCount).toBe(count);
        expect(result.truncated).toBe(cut);
        const column = result.columns[0];
        const mixed = literal === "'n/a'";
        expect(column?.baseType).toBe(mixed ? "unknown" : "float");
        expect(valueAt(column?.data ?? [], row - 1)).toBe(mixed ? "n/a" : 0.5);
        expect(valueAt(column?.data ?? [], row === 1 ? 1 : 0)).toBe(mixed ? "1" : 1);
      }
    } finally {
      await connection.close();
    }
  });

  it("widens a column after a single row fills a batch by bytes", async () => {
    const connection = await sqliteDriver().connect({ path }, context);
    try {
      const text = `SELECT 1 AS amount, printf('%${BATCH_BYTES}s', 'x') AS note UNION ALL SELECT 0.5, 'end'`;
      const handle = await connection.run(
        { kind: "sql", text, params: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 20000 },
      );
      expect(handle.columns[0]?.baseType).toBe("unknown");
      const result = await collect(handle, { ...limits, maxBytes: BATCH_BYTES + 128 });
      expect(result.columns[0]).toMatchObject({ baseType: "float", data: [1, 0.5] });
    } finally {
      await connection.close();
    }
  });

  it("ignores all cells of a dropped row, including values before the byte cut", async () => {
    const connection = await sqliteDriver().connect({ path }, context);
    try {
      const result = await collect(
        await connection.run(
          {
            kind: "sql",
            text: "SELECT 120 AS amount,1 AS id,'a' AS note UNION ALL SELECT 'x',2,printf('%300s','x')",
            params: [],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000, maxBytes: 16 },
        ),
        { ...limits, maxBytes: 16 },
      );
      expect(result.truncated).toBe(true);
      expect(result.columns.map((c) => c.baseType)).toEqual(["integer", "integer", "string"]);
      expect(result.columns.map((c) => valueAt(c.data, 0))).toEqual([120, 1, "a"]);
      const declared = await collect(
        await connection.run(
          {
            kind: "sql",
            text: "SELECT id, 'a' AS note FROM orders WHERE id=1 UNION ALL SELECT 'x',printf('%300s','x')",
            params: [],
            byHand: true,
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000, maxBytes: 16 },
        ),
        { ...limits, maxBytes: 16 },
      );
      expect(declared.truncated).toBe(true);
      expect(declared.columns.map((c) => valueAt(c.data, 0))).toEqual([1, "a"]);
    } finally {
      await connection.close();
    }
  });

  it("keeps exact digits when a wide integer shares an expression with a fraction", async () => {
    for (const values of [
      ["9223372036854775807", "0.5"],
      ["0.5", "9223372036854775807"],
    ]) {
      const result = await run(`SELECT ${values[0]} AS value UNION ALL SELECT ${values[1]}`);
      expect(result.columns[0]?.baseType).toBe("unknown");
      expect(result.columns[0]?.data).toEqual(values);
    }
  });

  it("has the zone functions the SQLite dialect calls outside UTC on every connection", async () => {
    const instant = Date.UTC(2026, 6, 1, 22, 15, 30, 250);
    const result = await run(
      "SELECT novi_to_zone(?, 'Europe/Podgorica') AS local, novi_from_zone(?, 'Europe/Podgorica') AS instant",
      [instant, "2026-07-02 00:15:30.250"],
    );
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([
      "2026-07-02 00:15:30.250",
      instant,
    ]);
  });

  it("registers exactly the functions its session names", async () => {
    const names = ALL_FUNCTIONS;
    const listed = await run(
      `SELECT name FROM pragma_function_list WHERE name LIKE 'novi\\_%' ESCAPE '\\' ORDER BY name`,
    );
    const found = new Set(
      Array.from({ length: listed.rowCount }, (_, index) =>
        valueAt(listed.columns[0]?.data ?? [], index),
      ),
    );
    expect([...found].sort()).toEqual([...names].sort());
    const result = await run(
      "SELECT novi_round(1234.56, -2) AS rounded, novi_fold('École') AS folded, novi_var_samp(x) AS v FROM (SELECT 1000000002.5 AS x UNION ALL SELECT 999999997.5 UNION ALL SELECT 1000000000 UNION ALL SELECT 1000000009)",
    );
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([
      1200,
      "école",
      expect.closeTo(24.416666666666668, 6),
    ]);
  });

  it("registers only what the session names, and refuses a name it does not have", async () => {
    const own = contextFor("sqlite", { fileRoots: [root], session: { functions: ["novi_fold"] } });
    const connection = await sqliteDriver().connect({ path }, own);
    try {
      const listed = await collect(
        await connection.run(
          {
            kind: "sql",
            text: "SELECT name FROM pragma_function_list WHERE name LIKE 'novi\\_%' ESCAPE '\\'",
            params: [],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
      expect(valueAt(listed.columns[0]?.data ?? [], 0)).toBe("novi_fold");
      expect(listed.rowCount).toBe(1);
    } finally {
      await connection.close();
    }
    const unknown = contextFor("sqlite", { fileRoots: [root], session: { functions: ["nope"] } });
    await expect(sqliteDriver().connect({ path }, unknown)).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("binds whole numbers as integers, so arithmetic with them stays whole", async () => {
    const connection = await sqliteDriver().connect({ path }, context);
    try {
      const result = await collect(
        await connection.run(
          {
            kind: "sql",
            text: "SELECT 9223372036854775806 + ? AS whole, typeof(?) AS kind",
            params: [1, 2],
            kinds: ["integer", "integer"],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
      // As a double, the sum would be 9223372036854775808.
      expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([
        "9223372036854775807",
        "integer",
      ]);
    } finally {
      await connection.close();
    }
  });

  it("binds booleans as 1 and 0", async () => {
    const result = await run("SELECT ? AS yes, ? AS no", [true, false]);
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([1, 0]);
  });

  it("reads the declared types of a view's columns", async () => {
    const result = await run("SELECT * FROM big_orders ORDER BY id");
    expect(result.columns.map((column) => column.baseType)).toEqual([
      "integer",
      "integer",
      "decimal",
      "datetime",
    ]);
  });

  it("names and types a statement's columns as it reads them, after another connection replaced a view", async () => {
    const dir = mkdtempSync(join(root, "replaced-"));
    const file = join(dir, "replaced.sqlite");
    const writer = new DatabaseSync(file);
    writer.exec(
      "CREATE TABLE facts (id INTEGER, status TEXT, total REAL); INSERT INTO facts VALUES (1, 'a', 1.5); CREATE VIEW shown AS SELECT id, status, total FROM facts",
    );
    const connection = await sqliteDriver().connect({ path: file }, context);
    try {
      const columns = async () => {
        const handle = await connection.run(
          { kind: "sql", text: "SELECT * FROM shown", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        );
        for await (const _ of handle.batches) {
          // Read to the end, so the connection is given back.
        }
        return handle.columns.map(({ name, databaseType }) => [name, databaseType]);
      };
      expect(await columns()).toEqual([
        ["id", "INTEGER"],
        ["status", "TEXT"],
        ["total", "REAL"],
      ]);
      writer.exec(
        "DROP VIEW shown; CREATE VIEW shown AS SELECT id, total AS status, status AS label FROM facts",
      );
      expect(await columns()).toEqual([
        ["id", "INTEGER"],
        ["status", "REAL"],
        ["label", "TEXT"],
      ]);
    } finally {
      await connection.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses ATTACH, temporary tables, and settings even through a read-only connection", async () => {
    for (const text of [
      `ATTACH '${join(root, "other.db")}' AS other`,
      "CREATE TEMP TABLE t (a)",
      "PRAGMA query_only = OFF",
      `VACUUM INTO '${join(root, "copy.db")}'`,
    ]) {
      await expect(run(text)).rejects.toMatchObject({ code: "invalid-query" });
    }
  });

  it("reports a primary key as one only where SQLite keeps it unique and never missing", async () => {
    const keyed = join(root, "keyed.db");
    const writer = new DatabaseSync(keyed);
    writer.exec(`
      CREATE TABLE by_id (id INTEGER PRIMARY KEY, a TEXT);
      CREATE TABLE by_code (code TEXT PRIMARY KEY, a TEXT);
      CREATE TABLE by_required (code TEXT NOT NULL PRIMARY KEY, a TEXT);
      CREATE TABLE by_pair (a TEXT, b INTEGER, PRIMARY KEY (a, b));
      CREATE TABLE without_ids (code TEXT PRIMARY KEY, a TEXT) WITHOUT ROWID;
      INSERT INTO by_code VALUES (NULL, 'x'), (NULL, 'y');
    `);
    writer.close();
    const connection = await sqliteDriver().connect({ path: keyed }, context);
    try {
      const tables = [];
      for await (const page of connection.introspect()) tables.push(...page);
      const keys = Object.fromEntries(
        tables.map((table) => [
          table.name,
          table.columns.flatMap((column) =>
            column.primaryKey || column.declaredPrimaryKey
              ? [[column.name, column.primaryKey ? "key" : "declared", column.nullable]]
              : [],
          ),
        ]),
      );
      expect(keys).toEqual({
        by_id: [["id", "key", false]],
        // Two rows hold no code: the key is declared, not kept.
        by_code: [["code", "declared", true]],
        by_required: [["code", "key", false]],
        by_pair: [
          ["a", "declared", true],
          ["b", "declared", true],
        ],
        without_ids: [["code", "key", false]],
      });
    } finally {
      await connection.close();
    }
  });

  it("reads row counts from ANALYZE's statistics, never by counting", async () => {
    const analyzed = join(root, "analyzed.db");
    const writer = new DatabaseSync(analyzed);
    writer.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); CREATE INDEX t_a ON t (a);");
    writer.exec(
      "INSERT INTO t (a) SELECT 'x' FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500) SELECT x FROM c)",
    );
    writer.exec("ANALYZE");
    writer.close();
    const connection = await sqliteDriver().connect({ path: analyzed }, context);
    try {
      const tables = [];
      for await (const page of connection.introspect()) tables.push(...page);
      expect(tables.map((table) => [table.name, table.rowEstimate])).toEqual([["t", 500]]);
      // SQLite keeps no table by a time: an administrator names its main one.
      expect(tables.map((table) => table.mainTime)).toEqual([null]);
      const plain = await sqliteDriver().connect({ path }, context);
      const unanalyzed = [];
      for await (const page of plain.introspect()) unanalyzed.push(...page);
      await plain.close();
      expect(unanalyzed.every((table) => table.rowEstimate === null)).toBe(true);
    } finally {
      await connection.close();
    }
  });
});

describe("a stopped SQLite run", () => {
  /** One step of many seconds: SQLite does not return to JavaScript until the count is done. */
  const LONG_STEP =
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 40000000) SELECT count(*) FROM c";

  it.each(["cancel", "timeout"])(
    "ends a scan and frees its only place within the grace on %s",
    async (why) => {
      const connection = await sqliteDriver().connect({ path, maxConnections: 1 }, context);
      try {
        const controller = new AbortController();
        const lingering: Promise<StopOutcome>[] = [];
        await connection.test();
        const running = connection.run(
          { kind: "sql", text: LONG_STEP, params: [] },
          {
            runId: TEST_RUN,
            signal: controller.signal,
            timeoutMs: why === "cancel" ? 60_000 : 200,
            lingering: (stopped) => lingering.push(stopped),
          },
        );
        const failed = expect(running).rejects.toMatchObject({
          code: why === "cancel" ? "query-cancelled" : "query-timeout",
        });
        const stoppedAt = Date.now() + 200;
        if (why === "cancel") {
          await new Promise((resolve) => setTimeout(resolve, 200));
          controller.abort();
        }
        await failed;
        expect(lingering).toHaveLength(1);
        let exitedAt = 0;
        void lingering[0]?.then(() => {
          exitedAt = Date.now();
        });
        // The replacement must wait for OS confirmation of the stop.
        const next = await connection.run(
          { kind: "sql", text: "SELECT 1 AS one", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 60_000 },
        );
        const startedAt = Date.now();
        const result = await collect(next, limits);
        expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(1);
        expect(exitedAt).toBeGreaterThan(0);
        expect(exitedAt).toBeLessThanOrEqual(startedAt);
        expect(exitedAt - stoppedAt).toBeLessThan(2000);
        await expect(lingering[0]).resolves.toEqual({ confirmed: true });
      } finally {
        await connection.close();
      }
    },
    30_000,
  );
});

it("fails a listing between pages and returns its only place to a complete listing", async () => {
  const file = join(root, "many.sqlite");
  const db = new DatabaseSync(file);
  for (let i = 0; i < 125; i++) db.exec(`CREATE TABLE t${i}(n INTEGER)`);
  db.close();
  const hosts = channel("novi.engine.host");
  let pid = 0;
  const observe = (event: unknown) => {
    pid = (event as { pid: number }).pid;
  };
  hosts.subscribe(observe);
  const connection = await sqliteDriver().connect({ path: file, maxConnections: 1 }, context);
  try {
    const listing = connection.introspect()[Symbol.asyncIterator]();
    const first = await listing.next();
    expect(first.done).toBe(false);
    expect(pid).toBeGreaterThan(1);
    process.kill(pid, "SIGKILL");
    await expect(listing.next()).rejects.toMatchObject({
      code: "query-failed",
      message: expect.stringContaining("engine was restarted"),
    });
    let count = 0;
    for await (const page of connection.introspect()) count += page.length;
    expect(count).toBe(125);
  } finally {
    hosts.unsubscribe(observe);
    await connection.close();
  }
});

it("hands over the whole SQLite text, including NULs, beside duplicate labels and binary data", async () => {
  const connection = await sqliteDriver().connect({ path }, context);
  try {
    const text = `-- a comment;
      ; SELECT ? AS v, 'a' || char(0) || 'b' AS v, json('{"key":1}') AS doc, x'410042' AS bytes, '"' AS q; -- end`;
    const result = await collect(
      await connection.run(
        { kind: "sql", text, params: ["a\0b\0🙂"] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
      ),
      limits,
    );
    expect(result.columns.map((c) => c.name)).toEqual(["v", "v", "doc", "bytes", "q"]);
    expect(result.columns.slice(0, 3).map((c) => valueAt(c.data, 0))).toEqual([
      "a\0b\0🙂",
      "a\0b",
      '{"key":1}',
    ]);
    expect(result.columns[3]?.baseType).toBe("binary");
    expect(valueAt(result.columns[4]?.data ?? [], 0)).toBe('"');
  } finally {
    await connection.close();
  }
});

it("names its pool's size in what it refuses, apart from the queries Novi runs at once", async () => {
  const open = async () => sqliteDriver().connect({ path, maxConnections: 17 }, context);
  await expect(open()).rejects.toThrow("Connections at most must be a whole number from 1 to 16.");
});
