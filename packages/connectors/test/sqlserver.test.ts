import dgram from "node:dgram";
import dns from "node:dns";
import { Socket } from "node:net";
import { type FormValue, NoviError } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readServerSettings } from "../src/drivers/server-settings.ts";
import { checkServer, prelude, sessionStatement } from "../src/drivers/sqlserver/driver.ts";
import { failureOf } from "../src/drivers/sqlserver/failures.ts";
import { checkSqlServerStatement } from "../src/drivers/sqlserver/gate.ts";
import { ConnectFailure } from "../src/drivers/sqlserver/session.ts";
import {
  boundValue,
  columnType,
  driverValue,
  resultColumn,
  retypedStatement,
  shortestReal,
  spelledType,
  textSizeFor,
} from "../src/drivers/sqlserver/values.ts";
import {
  type ConnectContext,
  type Connection,
  collect,
  type DriverValue,
  type IntrospectedTable,
  type RunHandle,
  type RunOptions,
  runLabel,
  type StopOutcome,
  sqlserverDriver,
} from "../src/index.ts";
import {
  conformanceAnswers,
  DIALECT_SESSION,
  PASSWORD,
  refusals,
  sqlserverContext,
  standInSettings,
} from "./engines/sqlserver.ts";
import { sharedCertificates } from "./support/certificates.ts";
import { checkCapabilities } from "./support/conformance.ts";
import { syntaxOf } from "./support/languages.ts";
import { localhostLookup } from "./support/loopback.ts";
import {
  NO_CERTIFICATE,
  type StandInOptions,
  startSqlServer,
} from "./support/sqlserver-standin.ts";
import type { TdsAnswer, TdsAsked, TdsStandIn } from "./support/tds-standin.ts";
import type { TdsValue } from "./support/tds-types.ts";

/**
 * SQL Server's driver: what it lets through, how it reads each type, what
 * its errors say, and, on a stand-in that speaks TDS (`tds-standin.ts`),
 * what it sends and in what order. No SQL Server is here: the conformance
 * suite runs on one that `NOVI_TEST_SQLSERVER_URL` names.
 */

const LABEL = "0193a000-0000-7000-8000-000000000001";
const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
  runId: LABEL,
  signal: new AbortController().signal,
  timeoutMs: 20_000,
  ...extra,
});
const sql = (text: string, params: (string | number | boolean | null)[] = []) => ({
  kind: "sql" as const,
  text,
  params,
  kinds: [],
});

/** The stand-ins' certificate; without `openssl` to make one, what needs a stand-in is skipped. */
const made = await sharedCertificates();
const onStandIn = describe.skipIf(made === null);
const standInNamed = (name: string) => (made === null ? `${name} (${NO_CERTIFICATE})` : name);

/** What was running when a test ended, closed after it. */
const open: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

/** A stand-in and a data source on it. */
async function source(
  standInOptions: StandInOptions = {},
  settings: FormValue = {},
  context: ConnectContext = sqlserverContext(),
  driverOptions: Parameters<typeof sqlserverDriver>[0] = {},
): Promise<{ standIn: TdsStandIn; connection: Connection }> {
  const standIn = await startSqlServer({ refuses: refusals, ...standInOptions });
  open.push(() => standIn.stop());
  const connection = await sqlserverDriver(driverOptions).connect(
    standInSettings(standIn.port, settings),
    context,
  );
  open.push(() => connection.close());
  return { standIn, connection };
}

/** One answer to every statement of the test's. */
const always = (answer: TdsAnswer) => () => answer;

async function rowsOf(handle: RunHandle): Promise<DriverValue[][]> {
  const rows: DriverValue[][] = [];
  for await (const batch of handle.batches) rows.push(...batch);
  return rows;
}

async function failure(work: Promise<unknown>): Promise<NoviError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(NoviError);
    return error as NoviError;
  }
  throw new Error("Expected the work to fail.");
}

describe("SQL Server's form", () => {
  it("declares its capabilities and a form that renders", () => {
    checkCapabilities(sqlserverDriver());
  });

  it("offers encrypted connections only, checked by default, with room for a server's own authority", () => {
    const controls = sqlserverDriver().form.sections.flatMap((section) => section.controls);
    expect(controls.find(({ key }) => key === "tls")).toMatchObject({
      default: "verify",
      options: [
        { value: "verify", label: "Encrypted and verified" },
        { value: "require", label: "Encrypted, certificate not checked" },
      ],
    });
    expect(controls.find(({ key }) => key === "caCertificate")).toMatchObject({
      visibleWhen: { key: "tls", in: ["verify"] },
    });
  });

  it("promises no more than SQL Server gives", () => {
    const { capabilities, displayName } = sqlserverDriver();
    expect(displayName).toBe("SQL Server (experimental)");
    expect(capabilities).toMatchObject({
      readOnly: "none",
      cancellation: "confirmed",
      limits: { time: false, rows: false, bytes: false, read: false },
    });
  });

  it("asks for the port of a named instance, and for the host alone", async () => {
    for (const host of ["db.example.com\\SALES", "tcp:db.example.com,1433", "db.example.com/x"]) {
      const error = await failure(
        sqlserverDriver().connect(standInSettings(1433, { host }), sqlserverContext()),
      );
      expect({ host, code: error.code }).toEqual({ host, code: "invalid-request" });
    }
  });
});

describe("what a statement may be", () => {
  const syntax = syntaxOf("sqlserver");
  const check = (text: string) => () => checkSqlServerStatement(text, syntax);

  it.each([
    "SELECT 1",
    "select [Set], [update] from [dbo].[Drop table]",
    'SELECT "Insert" FROM t',
    "SELECT N'DROP TABLE t; it''s text' AS x -- DELETE FROM t",
    "SELECT /* a /* nested */ EXEC sp_who */ 1",
    ";WITH a AS (SELECT 1 AS x) SELECT x FROM a;",
    "SELECT [a]]; DROP TABLE t] FROM t",
    "SELECT a.x FROM a INNER MERGE JOIN b ON a.x = b.x OPTION (MERGE JOIN, USE HINT ('DISABLE_OPTIMIZER_ROWGOAL'))",
    "SELECT x, COUNT(*) FROM t GROUP BY GROUPING SETS ((x), ())",
    "SELECT * FROM t ORDER BY x OFFSET 5 ROWS FETCH NEXT 5 ROWS ONLY",
    "SELECT CASE WHEN a = 1 THEN 'x' END FROM t",
    "SELECT CASE WHEN a = 1 THEN 'x' END [conversation] FROM t",
    // Another database's table, and a linked server's: the account's rights decide.
    "SELECT * FROM archive.dbo.orders AS a JOIN [srv\\one].sales.dbo.orders AS b ON a.id = b.id",
    "SELECT value FROM OPENJSON(@p1)",
    "SELECT 1e5, 0xAB, 1.5e-3",
    "SELECT Größe, naïve_set_ FROM Maße",
    "SELECT 'a\u2028b'",
  ])("lets %j through", (text) => {
    expect(check(text)).not.toThrow();
  });

  it.each([
    ["UPDATE t SET a = 1", /UPDATE statement would change/],
    ["EXEC sp_who", /would change/],
    ["WITH a AS (SELECT 1 AS x) DELETE FROM a", /would change/],
    // No semicolon parts two statements.
    ["SELECT 1 DROP TABLE t", /holds DROP/],
    ["SELECT 1\nEXECUTE ('DROP TABLE t')", /holds EXECUTE/],
    ["SELECT * FROM t WHERE x = 1 UPDATE t SET x = 2", /holds UPDATE/],
    ["SELECT 1 MERGE t USING s ON 1 = 1 WHEN MATCHED THEN DELETE", /holds MERGE/],
    ["SELECT 1 USE master", /holds USE/],
    ["SELECT 1 WAITFOR DELAY '01:00'", /holds WAITFOR/],
    ["SELECT 1 SET QUOTED_IDENTIFIER OFF", /holds SET/],
    ["SELECT 1 IF 1 = 1 SHUTDOWN", /holds IF/],
    ["SELECT * INTO copy FROM t", /creates a table/],
    ["SELECT * FROM OPENROWSET(BULK 'C:\\x', SINGLE_CLOB) AS x", /OPENROWSET reads a file/],
    ["SELECT * FROM OPENQUERY(other, 'SELECT 1')", /OPENQUERY runs a query of its own/],
    [
      "SELECT * FROM OPENDATASOURCE('MSOLEDBSQL', 'Server=other').db.dbo.t",
      /OPENDATASOURCE connects to another server/,
    ],
    ["SELECT * FROM t WITH (TABLOCKX)", /keeps everyone else/],
    ["SELECT NEXT VALUE FOR orders_seq", /takes a number from a sequence/],
    ["SELECT 1 {call sp_who}", /This call/],
    // Where the server may end a comment, a number, or a word that the lexer reads on.
    ["SELECT 1 -- a comment\rDROP TABLE t", /holds DROP/],
    ["SELECT 1 -- a comment\u2028DROP TABLE t", /holds DROP/],
    ["SELECT 1eDROP TABLE t", /holds DROP/],
    ["SELECT 0xSET", /holds SET/],
    ["SELECT 1 x\u200bDROP TABLE t", /holds DROP/],
    ["SELECT 1\0", /character that ends text/],
    ["SELECT 1; SELECT 2", /one statement at a time/],
    // What starts with a word that is not reserved needs a semicolon before it.
    ["SELECT 1; RECEIVE TOP (1) * FROM q", /one statement at a time/],
    ["SELECT 1; SEND ON CONVERSATION @p1", /one statement at a time/],
    ["SELECT 1; MOVE CONVERSATION @p1 TO @p2", /one statement at a time/],
    ["SELECT 1; GET CONVERSATION GROUP @p1 FROM q", /one statement at a time/],
    ["SELECT 1; THROW 50000, 'x', 1", /one statement at a time/],
    // And what starts with one a CASE ends with needs none.
    ["SELECT 1 END CONVERSATION @p1", /ends a conversation/],
    ["SELECT 1 END /* */ conversation 'x'", /ends a conversation/],
    ["RECEIVE TOP (1) * FROM q", /would change/],
    ["", /no statement/],
    ["SELECT 'open", /not closed/],
  ])("refuses %j", (text, message) => {
    const error = (() => {
      try {
        check(text)();
      } catch (thrown) {
        return thrown as NoviError;
      }
      return null;
    })();
    expect(error?.code).toBe("invalid-query");
    expect(error?.message).toMatch(message);
  });
});

describe("SQL Server's types", () => {
  it.each([
    ["int", "integer", null],
    ["bigint", "integer", null],
    ["bit", "boolean", null],
    ["float", "float", null],
    ["real", "float", null],
    ["decimal(10,2)", "decimal", null],
    ["numeric(38,0)", "decimal", null],
    ["money", "decimal", null],
    ["nvarchar(50) collate Latin1_General_100_CI_AS", "string", null],
    ["varchar(max)", "string", null],
    ["uniqueidentifier", "string", null],
    ["xml", "string", null],
    ["date", "date", "date"],
    ["time(7)", "time", null],
    ["datetime", "datetime", "local"],
    ["datetime2(3)", "datetime", "local"],
    ["smalldatetime", "datetime", "local"],
    ["datetimeoffset(3)", "datetime", "instant"],
    ["varbinary(16)", "binary", null],
    ["timestamp", "binary", null],
    ["geography", "binary", null],
    ["json", "json", null],
    ["sql_variant", "unknown", null],
  ])("reads %s as %s", (name, baseType, temporalStorage) => {
    expect(columnType(name)).toMatchObject({ baseType, temporalStorage });
  });

  it("writes a type as SQL Server does, from what its catalog says of a column", () => {
    const cases: [Parameters<typeof spelledType>, string][] = [
      [
        ["nvarchar", 100, 0, 0, "Latin1_General_CI_AS"],
        "nvarchar(50) collate Latin1_General_CI_AS",
      ],
      [["varchar", -1, 0, 0, null], "varchar(max)"],
      [["decimal", 9, 12, 2, null], "decimal(12,2)"],
      [["datetime2", 8, 27, 7, null], "datetime2(7)"],
      [["int", 4, 10, 0, null], "int"],
      [["varbinary", 16, 0, 0, null], "varbinary(16)"],
    ];
    for (const [from, spelled] of cases) expect(spelledType(...from)).toBe(spelled);
  });

  const described = (systemType: string | null, extra = {}) =>
    resultColumn({
      name: "x",
      systemType,
      collation: null,
      userSchema: null,
      userType: null,
      ...extra,
    });

  it("asks for what the client would round in another type", () => {
    expect(described("decimal(15,2)")).toMatchObject({ retyped: false, asked: "decimal(15,2)" });
    expect(described("decimal(16,2)")).toMatchObject({ retyped: true, asked: "varchar(41)" });
    expect(described("money")).toMatchObject({ retyped: true, asked: "binary(8)" });
    expect(described("smallmoney")).toMatchObject({ retyped: false });
    expect(described("ntext", { collation: "Latin1_General_CI_AS" })).toMatchObject({
      databaseType: "ntext collate Latin1_General_CI_AS",
      asked: "nvarchar(max) COLLATE Latin1_General_CI_AS",
    });
    expect(described(null, { userSchema: "sys", userType: "geography" })).toMatchObject({
      databaseType: "geography",
      baseType: "binary",
      asked: "[sys].[geography]",
    });
    // A name of the database's own is quoted, whatever it holds.
    expect(described(null, { userSchema: "a]b", userType: "c" }).asked).toBe("[a]]b].[c]");
  });

  it.each([
    "int) , ([x] int",
    "int; DROP TABLE t --",
    "int NULL",
    "varchar(10) COLLATE x",
    "varchar('x')",
    "[int]",
    'int"',
    "varchar(10",
    "varchar()",
    "decimal(10,2))",
    "int\n",
    "",
  ])("writes no type into a statement that is not spelled as one: %j", (systemType) => {
    expect(() => described(systemType)).toThrow(/has a type Novi does not know/);
  });

  it("takes every spelling a system type has", () => {
    for (const systemType of [
      "int",
      "varchar(max)",
      "nvarchar(4000)",
      "decimal(38,10)",
      "numeric(10, 2)",
      "datetime2(7)",
      "sql_variant",
      "vector(3)",
      "vector(3, float16)",
    ]) {
      expect(() => described(systemType)).not.toThrow();
    }
  });

  it("runs a statement with its result in other types, bound and never written into the text", () => {
    expect(retypedStatement([described("int"), described("decimal(38,2)")], 2)).toBe(
      "EXECUTE sys.sp_executesql @novi_text, @novi_params, @p1 = @p1, @p2 = @p2 WITH RESULT SETS (([c0] int NULL, [c1] varchar(41) NULL))",
    );
    expect(retypedStatement([described("money")], 0)).toBe(
      "EXECUTE sys.sp_executesql @novi_text WITH RESULT SETS (([c0] binary(8) NULL))",
    );
  });

  it("gives every decimal of fifteen digits back from the double it came in", () => {
    for (let scale = 0; scale <= 15; scale++) {
      for (const digits of ["999999999999999", "100000000000001", "123456789012345", "5", "0"]) {
        const written = digits.padStart(scale + 1, "0");
        const text =
          scale === 0
            ? written
            : `${written.slice(0, written.length - scale)}.${written.slice(-scale)}`;
        // As the client reads one.
        const double = Number(digits) / 10 ** scale;
        const reading = columnType(`decimal(15,${scale})`).reading;
        expect(driverValue(double, reading, 0)).toBe(text);
        expect(driverValue(-double, reading, 0)).toBe(digits === "0" ? text : `-${text}`);
      }
    }
  });

  it("reads money from the whole number of ten-thousandths it is", () => {
    const money = (value: bigint) => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigInt64BE(value);
      return driverValue(bytes, { kind: "money" }, 0);
    };
    expect(money(9223372036854775807n)).toBe("922337203685477.5807");
    expect(money(-9223372036854775808n)).toBe("-922337203685477.5808");
    expect(money(-1n)).toBe("-0.0001");
    expect(money(0n)).toBe("0.0000");
  });

  it("shows a real as the shortest number that is the same real", () => {
    for (const value of [0.1, 3.14, 16777216, 1.1754944e-38, 3.4028235e38, -2.5]) {
      expect(shortestReal(Math.fround(value))).toBe(value);
    }
  });

  it("refuses a value of another type than its column's, rather than show it wrong", () => {
    expect(() => driverValue("12", { kind: "money" }, 0)).toThrow(NoviError);
    expect(() => driverValue(5, { kind: "date" }, 0)).toThrow(NoviError);
  });
});

describe("bound values", () => {
  it("are sent in the type their kind says", () => {
    const cases: [Parameters<typeof boundValue>, object][] = [
      [[5, "integer"], { type: "Int", value: 5, declared: "int" }],
      [[-(2 ** 31), "integer"], { type: "Int", declared: "int" }],
      [[2 ** 31, "integer"], { type: "BigInt", value: "2147483648", declared: "bigint" }],
      [["9007199254740993", "integer"], { type: "BigInt", value: "9007199254740993" }],
      [[1.5, "number"], { type: "Float", value: 1.5, declared: "float" }],
      [[5e-324, "number"], { type: "Float", value: 0 }],
      [["12.50", "exact"], { type: "NVarChar", value: "12.50", declared: "nvarchar(4000)" }],
      [[true, "boolean"], { type: "Bit", value: true, declared: "bit" }],
      [["2024-01-02", "date"], { type: "NVarChar", declared: "nvarchar(4000)" }],
      [["0a0b", "zone"], { type: "VarBinary", declared: "varbinary(8000)" }],
      [["x".repeat(4001), "text"], { type: "NVarChar", declared: "nvarchar(max)" }],
      [[null, "integer"], { type: "Int", value: null }],
      [[null, "text"], { type: "NVarChar", value: null }],
      [[3, undefined], { type: "Int", value: 3 }],
      [[2.5, undefined], { type: "Float", value: 2.5 }],
    ];
    for (const [from, expected] of cases) {
      expect({ from, bound: boundValue(...from) }).toMatchObject({ from, bound: expected });
    }
    expect(boundValue("0a0b", "zone").value).toEqual(Buffer.from([10, 11]));
  });

  it("refuses what SQL Server cannot hold", () => {
    expect(() => boundValue(Number.POSITIVE_INFINITY, "number")).toThrow(/no infinite/);
    expect(() => boundValue("not hex", "zone")).toThrow(NoviError);
  });
});

describe("a run's session", () => {
  it("keeps to the 128 bytes a label may have, whatever its characters", () => {
    const written = (label: string) =>
      /^SET CONTEXT_INFO 0x([0-9a-f]*);$/m.exec(prelude(DIALECT_SESSION, label, 1_000, 2))?.[1];
    expect(written("x".repeat(128))).toBe("78".repeat(128));
    expect(written("x".repeat(500))).toBe("78".repeat(128));
    // Two bytes a character.
    expect(written("é".repeat(100))).toBe("c3a9".repeat(64));
    // The longest a run's own label is.
    expect(Buffer.from(runLabel("0".repeat(64)))).toHaveLength(73);
    expect(() => runLabel("0".repeat(65))).toThrow(NoviError);
  });

  it("has the dialect's settings, the run's label, and what bounds it, before its transaction", () => {
    const label = "novi-run-1";
    const text = prelude(DIALECT_SESSION, label, 62_000.7, 2050).split("\n");
    expect(text).toEqual([
      "SET LANGUAGE us_english;",
      "SET DATEFORMAT ymd;",
      "SET ANSI_NULLS ON;",
      "SET ANSI_PADDING ON;",
      "SET ANSI_WARNINGS ON;",
      "SET ARITHABORT ON;",
      "SET CONCAT_NULL_YIELDS_NULL ON;",
      "SET QUOTED_IDENTIFIER ON;",
      "SET NUMERIC_ROUNDABORT OFF;",
      `SET CONTEXT_INFO 0x${Buffer.from(label).toString("hex")};`,
      "SET DEADLOCK_PRIORITY LOW;",
      "SET LOCK_TIMEOUT 62000;",
      "SET TEXTSIZE 2050;",
      "BEGIN TRANSACTION;",
    ]);
  });

  it("refuses what it cannot set, rather than run without it", () => {
    expect(() => sessionStatement({ functions: ["novi_fold"] })).toThrow(/no functions/);
    expect(() => sessionStatement({ settings: { ROWCOUNT: 1 } })).toThrow(/cannot set ROWCOUNT/);
    expect(() => sessionStatement({ settings: { LANGUAGE: "x; DROP TABLE t" } })).toThrow(
      /cannot set LANGUAGE/,
    );
    // The statement gate reads double quotes as names.
    expect(() => sessionStatement({ settings: { QUOTED_IDENTIFIER: "OFF" } })).toThrow(
      /cannot set/,
    );
  });

  it("cuts long values past what a run may take, whatever a character takes", () => {
    expect(textSizeFor(3000)).toBe(6002);
    expect(textSizeFor(Number.POSITIVE_INFINITY)).toBe(2_147_483_647);
    expect(textSizeFor(2 ** 31)).toBe(2_147_483_647);
    expect(textSizeFor(-5)).toBe(2);
  });
});

describe("the server a source is on", () => {
  const found = (extra: Partial<Parameters<typeof checkServer>[0]> = {}) => ({
    version: "14.0.3465.1",
    edition: 3,
    level: 140,
    money: Buffer.from("ffffffffffffcfc7", "hex"),
    ...extra,
  });

  it.each([
    [{}, "SQL Server 2017 (14.0.3465.1)"],
    [{ version: "17.0.1000.7" }, "SQL Server 2025 (17.0.1000.7)"],
    [{ version: "18.0.1.1" }, "SQL Server 18.0.1.1"],
    // Azure's own report the version of 2014.
    [{ version: "12.0.2000.8", edition: 5 }, "Azure SQL Database"],
    [{ version: "12.0.2000.8", edition: 8 }, "Azure SQL Managed Instance"],
    [{ level: null }, "SQL Server 2017 (14.0.3465.1)"],
  ])("takes %j", (extra, shown) => {
    expect(checkServer(found(extra))).toBe(shown);
  });

  it.each([
    [{ version: "13.0.7024.30" }, /SQL Server 2016.*needs SQL Server 2017 or later/],
    [{ version: "" }, /needs SQL Server 2017/],
    [{ edition: 6 }, /dedicated SQL pool of Azure Synapse/],
    [{ edition: 11 }, /Fabric warehouse/],
    [{ level: 100 }, /compatibility level 100/],
    [{ money: Buffer.from("c7cfffffffffffff", "hex") }, /writes money in a way/],
  ])("refuses %j", (extra, message) => {
    expect(() => checkServer(found(extra))).toThrow(message);
  });
});

describe("what its errors say", () => {
  const settings = readServerSettings(standInSettings(1433), { port: 1433 });
  const said = (number: number, message = `Error ${number}.`) =>
    Object.assign(new Error(message), { code: "EREQUEST", number });
  const of = (error: unknown) => failureOf(error, settings) as NoviError;

  it.each([
    [229, "forbidden", /may not read this/],
    [125, "query-failed", /nested too deeply/],
    [8632, "query-failed", /too large for SQL Server to plan/],
    [8115, "query-failed", /past the largest the database holds/],
    [8134, "query-failed", /divides by zero/],
    [1205, "query-failed", /Run it again/],
    [1222, "query-timeout", /waited for rows another program is changing/],
    [10961, "query-timeout", /processor time an administrator allows/],
    [40613, "datasource-unavailable", /busy or restarting/],
    [11535, "invalid-query", /one statement at a time/],
    [208, "query-failed", /could not run this query/],
  ])("%i is %s", (number, code, message) => {
    const error = of(said(number));
    expect(error.code).toBe(code);
    expect(error.message).toMatch(message);
  });

  it("says a query that ran out of memory or space did", () => {
    for (const number of [701, 1105, 8645, 9002, 40551]) {
      expect(of(said(number)).details).toMatchObject({ exhausted: true });
    }
  });

  it("keeps the server's own words apart, the first that say why, and no password in them", () => {
    const error = of(
      new AggregateError([
        said(11501, "The batch could not be analyzed because of compile errors."),
        said(208, `Invalid object name '${PASSWORD}'.`),
      ]),
    );
    expect(error.details).toMatchObject({ databaseCode: "208" });
    expect(String(error.details?.databaseMessage)).toMatch(/Invalid object name/);
    expect(JSON.stringify(error.toBody())).not.toContain(PASSWORD);
    expect(error.cause).toBeUndefined();
  });

  it("holds the password nowhere in an error, whatever the server or the client says", () => {
    const words = `Login failed: ${PASSWORD} for novi_reader (password=${PASSWORD})`;
    const errors = [
      // A statement's: known, unknown, for want of room, passing, and one a person raised.
      ...[229, 8115, 1222, 208, 701, 40501, 50000].map((number) => said(number, words)),
      // A connection's, by the server's number, by one Novi does not know, and by none.
      ...[18456, 4060, 40615, 5].map(
        (number) => new ConnectFailure(new Error(words), [{ number, message: words }]),
      ),
      new ConnectFailure(new Error(words), []),
      Object.assign(new Error(words), { code: "ESOCKET" }),
      new Error(words),
    ];
    for (const error of errors) {
      const shown = of(error);
      expect(shown).toBeInstanceOf(NoviError);
      const all = [JSON.stringify(shown.toBody()), shown.message, String(shown.stack)];
      expect(all.join("\n")).not.toContain(PASSWORD);
      expect(shown.cause).toBeUndefined();
    }
  });

  it("explains a sign-in by what the server said with it", () => {
    const refused = (...numbers: number[]) =>
      of(
        new ConnectFailure(
          new Error("Login failed."),
          numbers.map((number) => ({ number, message: `${number}` })),
        ),
      );
    expect(refused(18456).message).toMatch(/refused the user name or password/);
    expect(refused(4060, 18456).message).toMatch(/could not open the database "shop"/);
    expect(refused(40615).message).toMatch(/Azure's firewall/);
    expect(refused(40613).message).toMatch(/busy or restarting/);
    for (const number of [18456, 4060, 40615, 40613, 5]) {
      expect(refused(number).code).toBe("datasource-unavailable");
    }
  });
});

onStandIn(standInNamed("on a stand-in that speaks TDS"), () => {
  it("describes a statement, runs it in a transaction, rolls that back, and resets the session", async () => {
    const { standIn, connection } = await source({
      answers: always({ columns: [{ name: "n", type: "int" }], rows: [[1]] }),
    });
    const text = "SELECT n FROM t WHERE a = @p1";
    const handle = await connection.run(
      { kind: "sql", text, params: ["x"], kinds: ["text"] },
      options(),
    );
    expect(handle.columns).toEqual([{ name: "n", databaseType: "int", baseType: "integer" }]);
    expect(handle.engineId).toBe(`novi-run-${LABEL}`);
    expect(await rowsOf(handle)).toEqual([[1]]);
    // The connection goes back behind the answer; the next run waits for it.
    await rowsOf(await connection.run(sql("SELECT 2"), options()));
    // `tedious` sets a session of its own first, and after a reset.
    const own = (each: TdsAsked) => each.kind === "batch" && each.text.startsWith("set ansi_nulls");
    const sent = standIn.asked.filter((each) => !own(each));
    expect(standIn.asked[0]).toSatisfy(own);
    const asked = sent.map((each) => [each.kind, each.text.split("\n")[0]]);
    expect(asked.slice(0, 5)).toEqual([
      ["statement", "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)),"],
      ["batch", "SET LANGUAGE us_english;"],
      ["describe", text],
      ["statement", text],
      ["batch", "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION"],
    ]);
    expect(sent[2]?.declared).toBe("@p1 nvarchar(4000)");
    expect(sent[3]?.values.get("p1")).toBe("x");
    // One connection served both, checked once.
    expect(standIn.logins).toHaveLength(1);
    expect(asked.filter(([, first]) => first?.includes("SERVERPROPERTY"))).toHaveLength(1);
  });

  it("signs in as Novi, for reading only", async () => {
    const { standIn, connection } = await source();
    expect(await connection.test()).toEqual({ version: "SQL Server 2022 (16.0.4165.4)" });
    expect(standIn.logins).toEqual([
      {
        user: "novi_reader",
        password: PASSWORD,
        database: "shop",
        app: "Novi",
        server: "127.0.0.1",
        readOnly: true,
        encrypted: true,
      },
    ]);
  });

  it("describes a statement alone where that is all it is asked", async () => {
    const { standIn, connection } = await source({
      answers: always({
        columns: [
          { name: "a", type: "nvarchar(20) collate Latin1_General_CI_AS" },
          { name: null, type: "decimal(38,2)" },
        ],
        rows: [["x", "1"]],
      }),
    });
    const handle = await connection.run({ ...sql("SELECT 1"), describeOnly: true }, options());
    expect(handle.columns).toEqual([
      { name: "a", databaseType: "nvarchar(20) collate Latin1_General_CI_AS", baseType: "string" },
      { name: "column 2", databaseType: "decimal(38,2)", baseType: "decimal" },
    ]);
    expect(await rowsOf(handle)).toEqual([]);
    expect(
      standIn.asked.filter((each) => each.text === "SELECT 1").map((each) => each.kind),
    ).toEqual(["describe"]);
  });

  it("reads every type exactly, asking for wide decimals as text and money as bytes", async () => {
    const values: [type: string, sent: TdsValue, read: DriverValue][] = [
      ["tinyint", 255, 255],
      ["bigint", -9223372036854775808n, "-9223372036854775808"],
      ["bit", true, true],
      ["float", 1.7976931348623157e308, 1.7976931348623157e308],
      ["real", 0.1, 0.1],
      ["decimal(12,2)", "-0.05", "-0.05"],
      [
        "decimal(38,10)",
        "-9999999999999999999999999999.0123456789",
        "-9999999999999999999999999999.0123456789",
      ],
      ["money", "-922337203685477.5808", "-922337203685477.5808"],
      ["smallmoney", "-214748.3648", "-214748.3648"],
      ["char(5)", "ab", "ab"],
      ["nchar(5)", " é ", " é"],
      ["varchar(9)", "ab  ", "ab  "],
      ["nvarchar(max)", "日本 \u{1f600}", "日本 \u{1f600}"],
      [
        "uniqueidentifier",
        "6F9619FF-8B86-D011-B42D-00C04FC964FF",
        "6f9619ff-8b86-d011-b42d-00c04fc964ff",
      ],
      ["date", "0001-01-01", "0001-01-01"],
      ["time(7)", "23:59:59.9999999", "23:59:59.999"],
      ["time(7)", "00:00:00.0000000", "00:00:00"],
      ["time(3)", "13:45:30.500", "13:45:30.5"],
      ["datetime2(7)", "2024-03-10 12:30:00.1239999", "2024-03-10 12:30:00.123"],
      ["datetime", "2024-03-10 12:30:00.0070000", "2024-03-10 12:30:00.007"],
      ["smalldatetime", "2024-03-10 12:30:00", "2024-03-10 12:30:00.000"],
      ["datetimeoffset(3)", "2024-03-10 12:30:00 +05:30", "2024-03-10T07:00:00.000Z"],
      ["varbinary(max)", Buffer.from([1, 2, 3]), { byteLength: 3 }],
      ["xml", "<a>é</a>", "<a>é</a>"],
      ["geography", Buffer.from([1, 2]), { byteLength: 2 }],
      ["json", '{"a": 1}', '{"a": 1}'],
    ];
    const columns = values.map(([type], index) => ({ name: `v${index}`, type }));
    const { standIn, connection } = await source({
      answers: always({ columns, rows: [values.map(([, sent]) => sent), values.map(() => null)] }),
    });
    const rows = await rowsOf(await connection.run(sql("SELECT 1"), options()));
    values.forEach(([type, , read], index) => {
      expect({ type, value: rows[0]?.[index] }).toEqual({ type, value: read });
      expect({ type, value: rows[1]?.[index] }).toEqual({ type, value: null });
    });
    const run = standIn.asked.find((each) => each.kind === "statement" && each.text === "SELECT 1");
    const askedFor = (type: string) => run?.retyped?.[values.findIndex(([each]) => each === type)];
    expect(askedFor("decimal(38,10)")).toBe("varchar(41)");
    expect(askedFor("money")).toBe("binary(8)");
    expect(askedFor("geography")).toBe("[sys].[geography]");
  });

  it("runs a statement as it is where nothing needs another type", async () => {
    const { standIn, connection } = await source({
      answers: always({ columns: [{ name: "a", type: "decimal(10,2)" }], rows: [["1.5"]] }),
    });
    expect(await rowsOf(await connection.run(sql("SELECT 1"), options()))).toEqual([["1.50"]]);
    expect(standIn.asked.at(-1)?.retyped ?? null).toBeNull();
  });

  it("ends a run at an error that comes after rows, and goes on after it", async () => {
    const { connection } = await source({
      answers: ({ text }) =>
        text === "SELECT 1 / x"
          ? {
              columns: [{ name: "a", type: "int" }],
              rows: Array.from({ length: 3000 }, (_, index) => [index]),
              error: { number: 8134, message: "Divide by zero error encountered." },
            }
          : { columns: [{ name: "a", type: "int" }], rows: [[1]] },
    });
    const handle = await connection.run(sql("SELECT 1 / x"), options());
    const error = await failure(rowsOf(handle));
    expect(error.message).toMatch(/divides by zero/);
    expect(await rowsOf(await connection.run(sql("SELECT 2"), options()))).toEqual([[1]]);
  });

  it.each([
    ["a plain result", "int"],
    ["a retyped one", "decimal(38,2)"],
  ])("refuses a statement that gives a second result after %s", async (_, type) => {
    const answer: TdsAnswer = {
      columns: [{ name: "a", type }],
      rows: [[1]],
      more: { columns: [{ name: "b", type: "int" }], rows: [[2]] },
    };
    const { connection } = await source({ answers: always(answer) });
    const error = await failure(
      (async () => rowsOf(await connection.run(sql("SELECT 1 SELECT 2"), options())))(),
    );
    expect(error.code).toBe("invalid-query");
    expect(error.message).toMatch(/one statement at a time/);
  });

  it("says a statement the server cannot read failed, before it is run", async () => {
    const { standIn, connection } = await source({ answers: () => null });
    const error = await failure(connection.run(sql("SELECT * FROM missing"), options()));
    expect(error.code).toBe("query-failed");
    expect(error.details).toMatchObject({ databaseCode: "208" });
    expect(standIn.asked.filter((each) => each.text.includes("missing"))).toHaveLength(1);
  });

  it("takes a new connection after one the server ended", async () => {
    const { standIn, connection } = await source({ answers: conformanceAnswers });
    expect(await rowsOf(await connection.run(sql("SELECT 1 AS a"), options()))).toEqual([[1]]);
    await vi.waitFor(() => expect(standIn.sessions()[0]?.inTransaction).toBe(false));
    standIn.drop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await rowsOf(await connection.run(sql("SELECT 2 AS a"), options()))).toEqual([[2]]);
    expect(standIn.logins).toHaveLength(2);
  });

  it("ends a run whose connection is lost, and says the stop was not confirmed", async () => {
    const { standIn, connection } = await source({
      answers: always({ columns: [{ name: "a", type: "int" }], rows: [[1]], works: 20_000 }),
    });
    const run = connection.run(sql("SELECT 1"), options());
    await vi.waitFor(() => expect(standIn.sessions()[0]?.running).toBe(`novi-run-${LABEL}`));
    standIn.drop();
    const error = await failure(run);
    expect(error.code).toBe("datasource-unavailable");
    expect(error.message).toMatch(/closed unexpectedly/);
  });

  it("counts a stop the server does not answer until the run's own limit", async () => {
    const { standIn, connection } = await source(
      {
        answers: always({ columns: [{ name: "a", type: "int" }], rows: [[1]], works: 20_000 }),
        ignoresAttention: true,
      },
      {},
      sqlserverContext(),
      { cancelLimitMs: 100 },
    );
    const stops: Promise<StopOutcome>[] = [];
    const started = Date.now();
    const error = await failure(
      connection.run(
        sql("SELECT 1"),
        options({ timeoutMs: 300, lingering: (stopped) => stops.push(stopped) }),
      ),
    );
    expect(error.code).toBe("query-timeout");
    expect(await Promise.all(stops)).toEqual([
      { confirmed: false, reason: expect.stringMatching(/connection ended/) },
    ]);
    expect(standIn.attentions()).toBe(1);
    // The engine's margin past the run's limit.
    expect(Date.now() - started).toBeGreaterThan(300);
  });

  it("ends the rows at a row of values no setting of the server cuts", async () => {
    const { standIn, connection } = await source({
      answers: always({
        columns: [
          { name: "n", type: "int" },
          { name: "doc", type: "xml" },
        ],
        rows: [
          [1, "<a/>"],
          [2, { repeat: "<a/>", count: 40_000_000 }],
        ],
      }),
    });
    const handle = await connection.run(sql("SELECT 1"), options({ maxBytes: 1_000_000 }));
    const result = await collect(handle, {
      maxRows: 100,
      maxBytes: 1_000_000,
      timeZone: "UTC",
      sourceTimeZone: "UTC",
    });
    expect([result.rowCount, result.truncated]).toEqual([1, true]);
    // The stop goes to the server behind the result.
    await vi.waitFor(() => expect(standIn.attentions()).toBe(1));
  });

  it("does not call binary cut by the server shorter than it is", async () => {
    const { connection } = await source({
      answers: always({
        columns: [{ name: "file", type: "varbinary(max)" }],
        rows: [[Buffer.alloc(1000)], [Buffer.alloc(5000)]],
      }),
    });
    const handle = await connection.run(sql("SELECT 1"), options({ maxBytes: 2000 }));
    expect(await rowsOf(handle)).toEqual([[{ byteLength: 1000 }], [{ oversize: 4002 }]]);
  });
});

onStandIn(standInNamed("the network"), () => {
  const answers = conformanceAnswers;
  const local = () => sqlserverContext({ lookup: localhostLookup });
  const authority = made?.ca ?? "";

  it("is encrypted and the server's name checked, unless the form says otherwise", async () => {
    const { standIn, connection } = await source(
      { answers },
      { host: "localhost", tls: null, caCertificate: authority },
      local(),
    );
    expect(await rowsOf(await connection.run(sql("SELECT 4 AS four"), options()))).toEqual([[4]]);
    expect(standIn.logins[0]).toMatchObject({ encrypted: true, password: PASSWORD });

    const to = async (settings: FormValue) => {
      const other = await sqlserverDriver().connect(
        standInSettings(standIn.port, settings),
        local(),
      );
      open.push(() => other.close());
      return other;
    };
    // An authority Novi does not know.
    const unknown = await failure((await to({ host: "localhost", tls: "verify" })).test());
    expect(unknown.message).toMatch(/not signed by an authority Novi trusts/);
    // A certificate for another name.
    const named = await failure(
      (await to({ host: "127.0.0.1", tls: "verify", caCertificate: authority })).test(),
    );
    expect(named.message).toMatch(/different host name/);
    // Nobody signed in where the server was not known.
    expect(standIn.logins).toHaveLength(1);
    await (await to({ tls: "require" })).test();
    expect(standIn.logins[1]).toMatchObject({ encrypted: true });
  });

  it("never carries the password in the clear: not by a choice, and not to a server that cannot encrypt", async () => {
    const without = await source({ tls: null });
    const refused = await failure(without.connection.test());
    expect(refused.message).toMatch(/does not accept encrypted connections/);
    expect(without.standIn.logins).toEqual([]);

    await expect(
      sqlserverDriver().connect(standInSettings(without.standIn.port, { tls: "disable" }), local()),
    ).rejects.toThrow(/must be one of: verify, require/);
  });

  it("goes on to the server it is sent to, once the operator's rules allow that one too", async () => {
    const second = await startSqlServer({ answers, refuses: refusals });
    open.push(() => second.stop());
    const lookup = async (host: string) =>
      host === "first.test" || host === "second.test"
        ? [{ address: "127.0.0.1", family: 4 }]
        : Promise.reject(new Error(`asked for ${host}`));
    const sent = { host: "second.test", port: second.port };
    const { standIn, connection } = await source(
      { sendsOnTo: sent },
      { host: "first.test" },
      sqlserverContext({ lookup }),
    );
    expect(await rowsOf(await connection.run(sql("SELECT 4 AS four"), options()))).toEqual([[4]]);
    expect([standIn.logins.length, second.logins.length]).toEqual([1, 1]);

    const refused = await source(
      { sendsOnTo: sent },
      { host: "first.test" },
      sqlserverContext({ lookup, allowedHosts: ["first.test"] }),
    );
    const error = await failure(refused.connection.test());
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/second\.test/);
    expect(second.logins).toHaveLength(1);
  });

  it("is reached only through sockets whose host Novi checked", async () => {
    const second = await startSqlServer({ answers, refuses: refusals });
    open.push(() => second.stop());
    const context = sqlserverContext({
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    /** The addresses checked and not yet connected to: each check lets one connection through. */
    const checked: string[] = [];
    const watched: ConnectContext = {
      ...context,
      syntax: (language) => context.syntax(language),
      resolveHost: async (host, port, how) => {
        const found = await context.resolveHost(host, port, how);
        checked.push(`${found.address}:${port}`);
        return found;
      },
    };
    const others: string[] = [];
    const connect = Socket.prototype.connect;
    let connections = 0;
    Socket.prototype.connect = function (this: Socket, ...args: unknown[]): Socket {
      const target = `${String(args[1])}:${String(args[0])}`;
      const index = checked.indexOf(target);
      if (index < 0) {
        others.push(JSON.stringify(args).slice(0, 200));
        throw new Error("A connection was opened past Novi's own socket.");
      }
      checked.splice(index, 1);
      connections++;
      return (connect as (...given: unknown[]) => Socket).apply(this, args);
    } as typeof connect;
    const packets = vi.spyOn(dgram, "createSocket");
    const names = vi.spyOn(dns, "lookup");
    try {
      const { standIn, connection } = await source(
        { sendsOnTo: { host: "second.test", port: second.port } },
        { host: "first.test" },
        watched,
      );
      // Nothing is connected to yet; the stand-in asked for its own address as it started.
      expect(connections).toBe(0);
      names.mockClear();
      await connection.test();
      expect(await rowsOf(await connection.run(sql("SELECT 4 AS four"), options()))).toEqual([[4]]);
      // Signed in again after the server went away, and stopped while it works.
      second.drop();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const slow = conformanceSlow();
      const error = await failure(connection.run(sql(slow), options({ timeoutMs: 200 })));
      expect(error.code).toBe("query-timeout");
      expect([standIn.logins.length, second.logins.length]).toEqual([2, 2]);
    } finally {
      Socket.prototype.connect = connect;
    }
    expect(others).toEqual([]);
    expect(checked).toEqual([]);
    // The first server, and the one it sends on to, twice.
    expect(connections).toBe(4);
    expect(packets).not.toHaveBeenCalled();
    expect(names).not.toHaveBeenCalled();
  });
});

/** The suite's slow statement, as the stand-in knows it. */
function conformanceSlow(): string {
  const places = Array.from({ length: 10 }, (_, place) => place);
  return `SELECT COUNT_BIG(*) AS n FROM ${places.map((place) => `digits AS d${place}`).join(" CROSS JOIN ")} WHERE ${places.map((place) => `d${place}.d`).join(" + ")} = 95`;
}

onStandIn(standInNamed("the catalog"), () => {
  const TABLES: StandInOptions["tables"] = [
    {
      schema: "sales",
      name: "Orders",
      description: "What people bought",
      rows: 1_250_000,
      columns: [
        { name: "OrderID", base: "int" },
        { name: "Region", base: "nvarchar", length: 40, collation: "Latin1_General_CI_AS" },
        { name: "Phone", base: "varchar", own: "PhoneNumber", length: 20, nullable: true },
        { name: "Place", base: null, own: "geography", length: -1 },
        { name: "Card", base: "nvarchar", length: 38, encrypted: true },
        { name: "Placed", base: "datetime2", scale: 7, description: "When it was placed" },
        { name: "Total", base: "money" },
        { name: "CustomerID", base: "int" },
        { name: "ParentRegion", base: "nvarchar", length: 40 },
        { name: "ParentID", base: "int" },
      ],
      key: { columns: ["OrderID"], clustered: false },
      clustered: ["Region", "Placed"],
      partitionedBy: ["Placed"],
      references: [
        {
          columns: ["CustomerID"],
          to: { schema: "crm", table: "Customers", columns: ["ID"] },
          untrusted: true,
        },
        {
          columns: ["ParentRegion", "ParentID"],
          to: { schema: "sales", table: "Orders", columns: ["Region", "OrderID"] },
        },
      ],
    },
    {
      schema: "sales",
      name: "Log",
      rows: 0,
      columns: [{ name: "Line", base: "nvarchar", length: -1 }],
    },
    { schema: "sales", name: "Feed", kind: "external", columns: [{ name: "a", base: "int" }] },
    {
      schema: "crm",
      name: "Customers",
      rows: 5,
      columns: [{ name: "ID", base: "int" }],
      key: { columns: ["ID"], clustered: true },
    },
    { schema: "crm", name: "Active", kind: "view", columns: [{ name: "ID", base: "int" }] },
  ];

  const listed = async (
    connection: Connection,
    introspect: Parameters<Connection["introspect"]>[0] = {},
  ) => {
    const tables: IntrospectedTable[] = [];
    for await (const page of connection.introspect(introspect)) tables.push(...page);
    return tables;
  };

  it("reads kinds, comments, types, keys, estimates, and what a table is kept by", async () => {
    const { connection } = await source({ tables: TABLES });
    const tables = await listed(connection);
    expect(
      tables.map((table) => [table.schema, table.name, table.kind, table.rowEstimate]),
    ).toEqual([
      ["crm", "Active", "view", null],
      ["crm", "Customers", "table", 5],
      ["sales", "Feed", "external", null],
      ["sales", "Log", "table", 0],
      ["sales", "Orders", "table", 1_250_000],
    ]);
    const orders = tables[4];
    expect(orders?.description).toBe("What people bought");
    expect(
      orders?.columns.map((column) => [column.name, column.databaseType, column.baseType]),
    ).toEqual([
      ["OrderID", "int", "integer"],
      ["Region", "nvarchar(20) collate Latin1_General_CI_AS", "string"],
      // A type made from another is the one it is made from.
      ["Phone", "varchar(20)", "string"],
      ["Place", "geography", "binary"],
      // Bytes to whoever holds no key.
      ["Card", "varbinary(max)", "binary"],
      ["Placed", "datetime2(7)", "datetime"],
      ["Total", "money", "decimal"],
      ["CustomerID", "int", "integer"],
      ["ParentRegion", "nvarchar(20)", "string"],
      ["ParentID", "int", "integer"],
    ]);
    expect(orders?.columns.filter((column) => column.primaryKey).map(({ name }) => name)).toEqual([
      "OrderID",
    ]);
    expect(orders?.columns[5]).toMatchObject({
      description: "When it was placed",
      temporalStorage: "local",
      position: 5,
    });
    expect(orders?.sortKey).toEqual(["Region", "Placed"]);
    expect(orders?.partitionKey).toEqual(["Placed"]);
    // A key of two columns is left out; one never checked is not called enforced.
    expect(orders?.foreignKeys).toEqual([
      {
        column: "CustomerID",
        references: { schema: "crm", table: "Customers", column: "ID" },
        enforced: false,
      },
    ]);
  });

  it("lists a page at a time, the schemas asked for, and goes on where it stopped", async () => {
    const many = Array.from({ length: 250 }, (_, index) => ({
      schema: index < 120 ? "a" : "b",
      name: `t${String(index).padStart(3, "0")}`,
      columns: [{ name: "x", base: "int" }],
    }));
    const { standIn, connection } = await source({ tables: many });
    const pages: number[] = [];
    for await (const page of connection.introspect()) pages.push(page.length);
    expect(pages).toEqual([100, 100, 50]);
    expect(await listed(connection, { schemas: ["b"] })).toHaveLength(130);
    const rest = await listed(connection, { after: { schema: "a", name: "t118" } });
    expect(rest.slice(0, 2).map((table) => `${table.schema}.${table.name}`)).toEqual([
      "a.t119",
      "b.t120",
    ]);
    expect(rest).toHaveLength(131);
    // Nothing of a name is written into a statement.
    expect(standIn.asked.filter((each) => /t118|'a'|'b'/.test(each.text))).toEqual([]);
  });

  it("stops when it is told to", async () => {
    const { connection } = await source({ tables: TABLES });
    const controller = new AbortController();
    controller.abort();
    const error = await failure(listed(connection, { signal: controller.signal }));
    expect(error.code).toBe("query-cancelled");
  });
});
