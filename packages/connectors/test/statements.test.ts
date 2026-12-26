import { describe, expect, it } from "vitest";
import { checkSqliteStatement } from "../src/drivers/sqlite/statement.ts";
import { createConnectContext } from "../src/index.ts";
import { lex } from "../src/sql-lexer.ts";
import { checkStatement, checkWholeText } from "../src/statement-gate.ts";
import { syntaxOf } from "./support/languages.ts";
import registered from "./support/registered.json" with { type: "json" };

/** SQL as SQLite, PostgreSQL, and MySQL declare it (`NativeSyntax`). */
const SQLITE = syntaxOf("sqlite");
const POSTGRES = syntaxOf("postgres");
const MYSQL = syntaxOf("mysql");

function code(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "thrown";
  }
}

describe("lex", () => {
  it("reads every language the server registers by its declaration alone", () => {
    for (const engine of registered) {
      for (const language of engine.languages) {
        const syntax = syntaxOf(engine.id, language.id);
        const text = "SELECT 'a;b' AS x -- c;\n /* ; */ FROM t; SELECT 2";
        expect({
          engine: engine.id,
          language: language.id,
          n: lex(text, syntax).statements.length,
        }).toEqual({ engine: engine.id, language: language.id, n: 2 });
      }
    }
  });

  it("reads DuckDB's SQL as DuckDB declares it: brackets make a list, and $$ a string", () => {
    const duckdb = syntaxOf("duckdb");
    // A bracket is no quoted name: the second statement is not hidden in a string.
    expect(lex("SELECT [']', 1]; SELECT '", duckdb).statements).toHaveLength(2);
    expect(lex("SELECT [']', 1]; SELECT '", SQLITE).statements).toHaveLength(1);
    expect(lex("SELECT $$a;b$$", duckdb).statements).toHaveLength(1);
  });

  it("reads double quotes as each language declares them: a name, or a string", () => {
    const [postgres] = lex('SELECT "a"', POSTGRES).statements;
    const [mysql] = lex('SELECT "a"', MYSQL).statements;
    expect(postgres?.tokens[1]?.kind).toBe("name");
    expect(mysql?.tokens[1]?.kind).toBe("string");
  });

  it("splits statements on semicolons outside strings, names, and comments", () => {
    const text = `SELECT ';' AS a, "x;y", [z;], \`w;\` -- c;\n /* ; */ FROM t; SELECT 2;;`;
    expect(lex(text, SQLITE).statements).toHaveLength(2);
  });

  it("knows PostgreSQL's dollar quotes, E-strings, and nested comments", () => {
    const text = "SELECT $$a;b$$, $tag$ ; $tag$, E'it\\'s;', 1 /* a /* b; */ c; */ FROM t";
    const lexed = lex(text, POSTGRES);
    expect(lexed.statements).toHaveLength(1);
    expect(lexed.unterminated).toBe(false);
  });

  it("reads PostgreSQL's positional parameters as parameters, not quotes", () => {
    const [statement] = lex("SELECT $1, a$b FROM t WHERE x = $2", POSTGRES).statements;
    expect(
      statement?.tokens.filter((token) => token.kind === "parameter").map((token) => token.text),
    ).toEqual(["$1", "$2"]);
  });

  it("knows MySQL's backslash escapes, hash comments, and that -- needs a space", () => {
    expect(lex("SELECT 'a\\';b' # x; y\n", MYSQL).statements).toHaveLength(1);
    expect(lex("SELECT 1--1", MYSQL).statements[0]?.tokens.map((t) => t.text)).toEqual([
      "SELECT",
      "1",
      "-",
      "-",
      "1",
    ]);
    expect(lex("SELECT /*! 1; */ 2", MYSQL).executableComment).toBe(true);
    expect(lex("SELECT /*!80000 1; */ 2", MYSQL).executableComment).toBe(true);
    expect(lex("SELECT /*M! 1; */ 2", MYSQL).executableComment).toBe(true);
    expect(lex("SELECT /*M!100100 1; */ 2", MYSQL).executableComment).toBe(true);
    // An optimizer hint and a plain comment run nothing.
    expect(lex("SELECT /*+ MAX_EXECUTION_TIME(1) */ 2", MYSQL).executableComment).toBe(false);
    expect(lex("SELECT /* M! */ 2", MYSQL).executableComment).toBe(false);
    // Elsewhere `/*!` is an ordinary comment.
    expect(lex("SELECT /*! 1 */ 2", POSTGRES).executableComment).toBe(false);
  });

  it("reads a string of three quotes where a language declares one, whatever quotes it holds", () => {
    const syntax = {
      ...MYSQL,
      strings: [
        { quote: "'" as const, backslash: true, triple: true },
        { quote: '"' as const, backslash: true, triple: true },
      ],
    };
    // Read as strings of one quote, the text after `a'b` would seem to be inside one.
    const two = "SELECT '''a'b'''; DROP TABLE t --'";
    expect(lex(two, syntax).statements).toHaveLength(2);
    expect(lex(two, MYSQL).statements).toHaveLength(1);
    for (const text of [
      `SELECT '''a;'b\\''';''', ''`,
      `SELECT """a;"b;""", ''''''`,
      "SELECT r'''a;''' , 'x'",
    ]) {
      const { statements, unterminated } = lex(text, syntax);
      expect({ text, n: statements.length, unterminated }).toEqual({
        text,
        n: 1,
        unterminated: false,
      });
    }
    expect(lex("SELECT '''a'", syntax).unterminated).toBe(true);
  });

  it("ends a name in brackets at the first ], or past a doubled one where the language says so", () => {
    const text = "SELECT 1 AS [a]]'] ; DROP TABLE t --'";
    const doubled = { ...SQLITE, identifierBracketDoubled: true };
    // SQLite's name ends at the first bracket: what follows is an odd bracket and a string.
    expect(lex(text, SQLITE).statements).toHaveLength(1);
    // Read as T-SQL reads it, the second statement is seen.
    const lexed = lex(text, doubled);
    expect(lexed.statements).toHaveLength(2);
    expect(lexed.statements[0]?.tokens.at(-1)).toMatchObject({ kind: "name", text: "[a]]']" });
    expect(lex("SELECT [a]]", doubled).unterminated).toBe(true);
  });

  it("ends a raw string at its first quote, where a language has them", () => {
    const raw = { ...MYSQL, rawStrings: true };
    const text = "SELECT r'\\'; DROP TABLE t --'";
    expect(lex(text, raw).statements).toHaveLength(2);
    expect(lex(text, MYSQL).statements).toHaveLength(1);
    expect(lex('SELECT R"\\"; SELECT 2', raw).statements).toHaveLength(2);
    // The string after it is an ordinary one, whose backslash escapes.
    expect(lex("SELECT r'a''\\'; b'", raw).statements).toHaveLength(1);
    // A word that ends in r is no prefix.
    expect(lex("SELECT 1 AS chr'\\'; b'", raw).statements).toHaveLength(1);
    expect(lex("SELECT r'a", raw).unterminated).toBe(true);
  });

  it("reports unterminated strings and comments", () => {
    expect(lex("SELECT 'abc", SQLITE).unterminated).toBe(true);
    expect(lex("SELECT 1 /* open", SQLITE).unterminated).toBe(true);
    expect(lex("SELECT $q$ open", POSTGRES).unterminated).toBe(true);
  });

  it("drops empty statements and comments", () => {
    expect(lex("  ;; -- nothing\n /* at all */ ;", SQLITE).statements).toHaveLength(0);
  });
});

describe("the SQLite gate", () => {
  it.each([
    "SELECT 1",
    "  -- a comment\n  select * from t",
    "/* c */ SELECT 1;",
    "WITH a AS (SELECT 1), b(x) AS (SELECT 2) SELECT * FROM a, b",
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3) SELECT x FROM c",
    "VALUES (1), (2)",
    "(SELECT 1) UNION (SELECT 2)",
    "EXPLAIN QUERY PLAN SELECT * FROM t",
    "EXPLAIN SELECT 1",
    "PRAGMA table_info(orders)",
    "PRAGMA main.table_info('orders')",
    "PRAGMA foreign_key_list(orders)",
    "PRAGMA compile_options",
    "SELECT 'DELETE FROM t; DROP TABLE t' AS text",
    'SELECT "insert" FROM t',
  ])("lets through: %s", (text) => {
    expect(code(() => checkSqliteStatement(text, SQLITE))).toBeNull();
  });

  it.each([
    ["SELECT 1; SELECT 2", "invalid-query"],
    ["SELECT 1; -- one more\n DELETE FROM t", "invalid-query"],
    ["INSERT INTO t VALUES (1)", "invalid-query"],
    ["  /* sneaky */ UPDATE t SET a = 1", "invalid-query"],
    ["DELETE FROM t", "invalid-query"],
    ["CREATE TABLE x (a)", "invalid-query"],
    ["CREATE TEMP TABLE x (a)", "invalid-query"],
    ["DROP TABLE t", "invalid-query"],
    ["ATTACH 'other.db' AS other", "invalid-query"],
    ["DETACH other", "invalid-query"],
    ["VACUUM", "invalid-query"],
    ["VACUUM INTO '/tmp/copy.db'", "invalid-query"],
    ["REPLACE INTO t VALUES (1)", "invalid-query"],
    ["PRAGMA journal_mode = WAL", "invalid-query"],
    ["PRAGMA user_version(5)", "invalid-query"],
    ["PRAGMA writable_schema = ON", "invalid-query"],
    ["PRAGMA query_only = OFF", "invalid-query"],
    ["PRAGMA table_info = 1", "invalid-query"],
    ["WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", "invalid-query"],
    ["WITH x AS (SELECT 1) DELETE FROM t", "invalid-query"],
    ["EXPLAIN DELETE FROM t", "invalid-query"],
    ["BEGIN", "invalid-query"],
    ["ANALYZE", "invalid-query"],
    ["", "invalid-query"],
    ["-- only a comment", "invalid-query"],
    ["SELECT 'unterminated", "invalid-query"],
  ])("refuses: %s", (text, expected) => {
    expect(code(() => checkSqliteStatement(text, SQLITE))).toBe(expected);
  });

  it("says why it refuses", () => {
    expect(() => checkSqliteStatement("SELECT 1; SELECT 2", SQLITE)).toThrow(
      /one statement at a time/,
    );
    expect(() => checkSqliteStatement("DROP TABLE t", SQLITE)).toThrow(/DROP/);
  });
});

describe("the PostgreSQL rules", () => {
  const reads = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "EXPLAIN"]);
  const check = (text: string) => code(() => checkStatement(text, { syntax: POSTGRES, reads }));

  it.each([
    "SELECT $1::int",
    "SELECT $$;$$",
    "TABLE orders",
    "SHOW TimeZone",
    "EXPLAIN SELECT 1",
    "WITH x AS MATERIALIZED (SELECT 1) SELECT * FROM x",
  ])("lets through: %s", (text) => {
    expect(check(text)).toBeNull();
  });

  it.each([
    "SELECT 1; SELECT 2",
    "COPY t TO PROGRAM 'id'",
    "DO $$ BEGIN END $$",
    "SET search_path = x",
    "CALL p()",
    "LISTEN x",
    "INSERT INTO t VALUES (1)",
    "WITH x AS (SELECT 1) UPDATE t SET a = 1",
  ])("refuses: %s", (text) => {
    expect(check(text)).toBe("invalid-query");
  });
});

describe("the MySQL rules", () => {
  const reads = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);
  const refusedWords = new Map([["INTO", "no INTO"]]);
  const check = (text: string) =>
    code(() => checkStatement(text, { syntax: MYSQL, reads, refusedWords }));

  it.each(["SELECT 1", "SHOW TABLES", "DESCRIBE orders", "SELECT 'a\\'b' # comment"])(
    "lets through: %s",
    (text) => {
      expect(check(text)).toBeNull();
    },
  );

  it.each([
    "SELECT 1; SELECT 2",
    "SELECT * FROM t INTO OUTFILE '/tmp/x'",
    "SELECT 1 INTO @x",
    "SELECT /*! 1; DROP TABLE t */ 2",
    "SELECT /*M! 1; DROP TABLE t */ 2",
    "SELECT /*M!100000 INTO OUTFILE '/tmp/x' */ 1",
    "SET @x = 1",
    "LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t",
    "HANDLER t OPEN",
    "DO SLEEP(1)",
    "INSERT INTO t VALUES (1)",
  ])("refuses: %s", (text) => {
    expect(check(text)).toBe("invalid-query");
  });
});

describe("a connect context's syntax", () => {
  it("is what the server gave for each language, and refuses one it gave none for", () => {
    const context = createConnectContext({ languages: { sql: POSTGRES } });
    expect(context.syntax("sql")).toBe(POSTGRES);
    expect(() => context.syntax("influxql")).toThrow(
      expect.objectContaining({ code: "unsupported" }),
    );
    expect(() => createConnectContext().syntax("sql")).toThrow(/was not told how this engine/);
  });
});

describe("checkWholeText", () => {
  it("refuses text its engine would read only up to U+0000, without repeating it", () => {
    let refused: unknown = null;
    try {
      checkWholeText("SELECT secret FROM t \0 WHERE id = 1");
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({
      code: "invalid-query",
      message: expect.stringContaining("U+0000"),
    });
    expect(String(refused)).not.toContain("secret");
  });

  it("lets every other character through", () => {
    for (const text of ["", "SELECT '\u0001\t\r\n 😀 \ufffd' -- \u001f"])
      expect(code(() => checkWholeText(text))).toBeNull();
  });
});
