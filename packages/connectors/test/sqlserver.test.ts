import { NoviError, type ParamKind } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkServer, prelude, sessionStatement } from "../src/drivers/sqlserver/driver.ts";
import { failureOf } from "../src/drivers/sqlserver/failures.ts";
import { checkSqlServerStatement } from "../src/drivers/sqlserver/gate.ts";
import { readSqlServerSettings } from "../src/drivers/sqlserver/routes.ts";
import { ConnectFailure, Session } from "../src/drivers/sqlserver/session.ts";
import {
  boundValue,
  columnType,
  type DescribedColumn,
  driverValue,
  isAsDescribed,
  resultColumn,
  type SentColumn,
  shortestReal,
  spelledType,
  textSizeFor,
} from "../src/drivers/sqlserver/values.ts";
import {
  type Connection,
  collect,
  type DriverValue,
  type IntrospectedTable,
  type RunEnd,
  type RunHandle,
  runLabel,
  sqlserverDriver,
} from "../src/index.ts";
import {
  DIALECT_SESSION,
  PASSWORD,
  sqlserverContext,
  standInSettings,
} from "./engines/sqlserver.ts";
import { checkCapabilities } from "./support/conformance.ts";
import { syntaxOf } from "./support/languages.ts";
import {
  always,
  closeOpened,
  failure,
  onStandIn,
  options,
  RUN_ID,
  rowsOf,
  source,
  sql,
} from "./support/sqlserver-source.ts";
import type { StandInOptions, StandInTable } from "./support/sqlserver-standin.ts";
import type { TdsAnswer, TdsAsked, TdsColumn } from "./support/tds-standin.ts";
import type { TdsValue } from "./support/tds-types.ts";

/**
 * SQL Server's driver: what it lets through, how it reads each type, what
 * its errors say, and, on a stand-in that speaks TDS (`tds-standin.ts`),
 * what it sends and in what order. What it connects to, and how it stops, is
 * `sqlserver-connection.test.ts`'s. No SQL Server is here: the conformance
 * suite runs on one that `NOVI_TEST_SQLSERVER_URL` names.
 */

afterEach(closeOpened);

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
    const { capabilities, displayName, experimental } = sqlserverDriver();
    expect({ displayName, experimental }).toEqual({
      displayName: "SQL Server",
      experimental: false,
    });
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

  it("says which of the hosts the server may send Novi on to it cannot read", async () => {
    for (const entry of ["db.test:1433", "https://db.test", "10.0.0.0/64"]) {
      const settings = standInSettings(1433, { routedHosts: `replica.test, ${entry}` });
      const error = await failure(sqlserverDriver().connect(settings, sqlserverContext()));
      expect(error.code).toBe("invalid-request");
      expect(error.message).toContain(`“${entry}” names no host`);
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

  const described = (systemType: string | null, extra: Partial<DescribedColumn> = {}) => ({
    name: "x",
    systemType,
    collation: null,
    userType: null,
    ...extra,
  });

  it("names a column of a result as SQL Server does, with its collation, and one of an assembly by its own type", () => {
    expect(resultColumn(described("ntext", { collation: "Latin1_General_CI_AS" }))).toMatchObject({
      databaseType: "ntext collate Latin1_General_CI_AS",
      baseType: "string",
    });
    expect(resultColumn(described(null, { userType: "geography" }))).toMatchObject({
      databaseType: "geography",
      baseType: "binary",
    });
  });

  it.each<[string | null, Omit<SentColumn, "colName">, boolean]>([
    // The types of a column that may be null, and of one that may not.
    ["int", { type: { name: "IntN" }, dataLength: 4 }, true],
    ["int", { type: { name: "Int" } }, true],
    ["bigint", { type: { name: "IntN" }, dataLength: 4 }, false],
    ["tinyint", { type: { name: "IntN" }, dataLength: 1 }, true],
    ["bit", { type: { name: "BitN" }, dataLength: 1 }, true],
    ["float", { type: { name: "FloatN" }, dataLength: 8 }, true],
    ["float(53)", { type: { name: "FloatN" }, dataLength: 8 }, true],
    ["real", { type: { name: "FloatN" }, dataLength: 8 }, false],
    ["money", { type: { name: "MoneyN" }, dataLength: 8 }, true],
    ["smallmoney", { type: { name: "MoneyN" }, dataLength: 8 }, false],
    ["datetime", { type: { name: "DateTimeN" }, dataLength: 8 }, true],
    ["smalldatetime", { type: { name: "DateTimeN" }, dataLength: 4 }, true],
    ["datetime2", { type: { name: "DateTime2" }, scale: 7 }, true],
    ["datetime2(3)", { type: { name: "DateTime2" }, scale: 7 }, false],
    ["datetimeoffset(3)", { type: { name: "DateTimeOffset" }, scale: 3 }, true],
    ["decimal(10,2)", { type: { name: "DecimalN" }, dataLength: 9, precision: 10, scale: 2 }, true],
    [
      "numeric(10, 2)",
      { type: { name: "NumericN" }, dataLength: 9, precision: 10, scale: 2 },
      true,
    ],
    ["decimal", { type: { name: "DecimalN" }, dataLength: 9, precision: 18, scale: 0 }, true],
    [
      "decimal(10,2)",
      { type: { name: "DecimalN" }, dataLength: 9, precision: 10, scale: 4 },
      false,
    ],
    ["nvarchar(50)", { type: { name: "NVarChar" }, dataLength: 100 }, true],
    ["nvarchar(50)", { type: { name: "NVarChar" }, dataLength: 200 }, false],
    ["varchar(max)", { type: { name: "VarChar" }, dataLength: 65_535 }, true],
    ["sysname", { type: { name: "NVarChar" }, dataLength: 256 }, true],
    ["ntext", { type: { name: "NText" }, dataLength: 2_147_483_646 }, true],
    ["timestamp", { type: { name: "Binary" }, dataLength: 8 }, true],
    ["xml", { type: { name: "Xml" } }, true],
    ["json", { type: { name: "VarChar" }, dataLength: 65_535 }, true],
    ["vector(3, float16)", { type: { name: "VarChar" }, dataLength: 65_535 }, true],
    ["sql_variant", { type: { name: "Variant" }, dataLength: 8009 }, true],
    [null, { type: { name: "UDT" }, udtInfo: { typeName: "geography" } }, true],
    [null, { type: { name: "UDT" }, udtInfo: { typeName: "geometry" } }, false],
    // A type of a later SQL Server's, which nothing sent can be held to.
    ["quaternion(4)", { type: { name: "VarBinary" }, dataLength: 32 }, false],
    ["quaternion(4)", { type: { name: "NVarChar" }, dataLength: 65_535 }, false],
  ])("takes %s sent as %j as the column described: %s", (systemType, sent, same) => {
    const column = described(systemType, systemType === null ? { userType: "geography" } : {});
    expect(isAsDescribed([column], [{ colName: "x", ...sent }])).toBe(same);
  });

  it("shows a real as the shortest number that is the same real", () => {
    for (const value of [0.1, 3.14, 16777216, 1.1754944e-38, 3.4028235e38, -2.5]) {
      expect(shortestReal(Math.fround(value))).toBe(value);
    }
  });

  it("refuses a value of another type than its column's, rather than show it wrong", () => {
    // What the client reads of an amount by itself, rounded to a double.
    expect(() => driverValue(12.5, { kind: "exact" }, 0)).toThrow(NoviError);
    expect(() => driverValue(12.5, { kind: "variant" }, 0)).toThrow(NoviError);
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
  ])("refuses %j", (extra, message) => {
    expect(() => checkServer(found(extra))).toThrow(message);
  });
});

describe("what its errors say", () => {
  const settings = readSqlServerSettings(standInSettings(1433), { port: 1433 });
  const said = (number: number, message = `Error ${number}.`) =>
    Object.assign(new Error(message), { code: "EREQUEST", number });
  const of = (error: unknown) => failureOf(error, settings) as NoviError;

  it.each([
    [229, "forbidden", /may not read this/],
    [125, "query-failed", /formulas build on each other too deeply for SQL Server/],
    [191, "query-failed", /formulas build on each other too deeply for SQL Server/],
    [8632, "query-failed", /too large for SQL Server to plan/],
    [8115, "query-failed", /past the largest the database holds/],
    [8134, "query-failed", /divides by zero/],
    [1205, "query-failed", /Run it again/],
    [1222, "query-timeout", /waited for rows another program is changing/],
    [10961, "query-timeout", /processor time an administrator allows/],
    [40549, "query-timeout", /how long it had run/],
    [40613, "datasource-unavailable", /busy or restarting/],
    [596, "datasource-unavailable", /ended the connection/],
    [208, "query-failed", /could not run this query/],
  ])("%i is %s", (number, code, message) => {
    const error = of(said(number));
    expect(error.code).toBe(code);
    expect(error.message).toMatch(message);
  });

  it("says a query needs more than the server gives one only where the server says so", () => {
    for (const number of [8657, 40550, 40551, 40552, 40553]) {
      const error = of(said(number));
      expect({ number, details: error.details }).toMatchObject({
        number,
        details: { exhausted: true, databaseCode: String(number) },
      });
    }
    // Room, workers, or space that other work had: another try may find it.
    for (const number of [701, 1105, 8645, 8651, 9002, 10928, 10929, 10936, 40501, 49918]) {
      const error = of(said(number, `Resource ID : 1. Error ${number}.`));
      expect({ number, code: error.code, details: error.details }).toEqual({
        number,
        code: "query-failed",
        details: {
          databaseCode: String(number),
          databaseMessage: `Resource ID : 1. Error ${number}.`,
        },
      });
      expect(error.message).toMatch(/in use by other work\. Run it again in a minute/);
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
    expect(refused(10928).message).toMatch(/busy or restarting/);
    // One Novi has no words for: the server's.
    expect(refused(5).message).toBe("The database refused Novi's connection: 5");
    for (const number of [18456, 4060, 40615, 40613, 10928, 5]) {
      expect(refused(number)).toMatchObject({
        code: "datasource-unavailable",
        details: { databaseCode: String(number), databaseMessage: String(number) },
      });
    }
  });
});

onStandIn("on a stand-in that speaks TDS", () => {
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
    expect(handle.engineId).toBe(`novi-run-${RUN_ID}`);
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

  it("reads every type exactly", async () => {
    const values: [type: string, sent: TdsValue, read: DriverValue][] = [
      ["tinyint", 255, 255],
      ["bigint", -9223372036854775808n, "-9223372036854775808"],
      ["bit", true, true],
      ["float", 1.7976931348623157e308, 1.7976931348623157e308],
      ["real", 0.1, 0.1],
      ["decimal(12,2)", "-0.05", "-0.05"],
      ["decimal(9,0)", "999999999", "999999999"],
      ["decimal(15,2)", "9999999999999.99", "9999999999999.99"],
      ["decimal(16,2)", "99999999999999.99", "99999999999999.99"],
      ["numeric(28,28)", "0.1234567890123456789012345678", "0.1234567890123456789012345678"],
      [
        "decimal(38,10)",
        "-9999999999999999999999999999.0123456789",
        "-9999999999999999999999999999.0123456789",
      ],
      ["decimal(38,0)", `${10n ** 38n - 1n}`, `${10n ** 38n - 1n}`],
      ["money", "922337203685477.5807", "922337203685477.5807"],
      ["money", "-922337203685477.5808", "-922337203685477.5808"],
      ["money", "-0.0001", "-0.0001"],
      ["money", "0", "0.0000"],
      ["smallmoney", "-214748.3648", "-214748.3648"],
      ["char(5)", "ab", "ab"],
      ["nchar(5)", " é ", " é"],
      ["varchar(9)", "ab  ", "ab  "],
      ["nvarchar(max)", "日本 \u{1f600}", "日本 \u{1f600}"],
      ["text", "é", "é"],
      ["ntext", "日本", "日本"],
      ["image", Buffer.from([1, 2, 3]), { byteLength: 3 }],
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
      ["timestamp", Buffer.alloc(8), { byteLength: 8 }],
      ["xml", "<a>é</a>", "<a>é</a>"],
      ["geography", Buffer.from([1, 2]), { byteLength: 2 }],
      ["json", '{"a": 1}', '{"a": 1}'],
    ];
    const columns = values.map(([type], index) => ({ name: `v${index}`, type }));
    const { connection } = await source({
      answers: always({ columns, rows: [values.map(([, sent]) => sent), values.map(() => null)] }),
    });
    const rows = await rowsOf(await connection.run(sql("SELECT 1"), options()));
    values.forEach(([type, , read], index) => {
      expect({ type, value: rows[0]?.[index] }).toEqual({ type, value: read });
      expect({ type, value: rows[1]?.[index] }).toEqual({ type, value: null });
    });
  });

  it("shows a value of an sql_variant as a column of the type it has does, every digit of it", async () => {
    const held: [variant: string, value: string | number | boolean | Buffer, shown: string][] = [
      [
        "decimal(38,10)",
        "-9999999999999999999999999999.0123456789",
        "-9999999999999999999999999999.0123456789",
      ],
      ["numeric(20,2)", "123456789012345678.90", "123456789012345678.90"],
      ["money", "922337203685477.5807", "922337203685477.5807"],
      ["smallmoney", "-0.0001", "-0.0001"],
      ["bigint", "9223372036854775807", "9223372036854775807"],
      ["int", -5, "-5"],
      ["bit", true, "true"],
      ["float", 0.1, "0.1"],
      ["real", 0.1, "0.1"],
      ["nvarchar(20)", "日本", "日本"],
      // Read in the code page of its own collation.
      ["varchar(20)", "Привет", "Привет"],
      ["date", "2024-03-10", "2024-03-10"],
      ["time(3)", "13:45:30.500", "13:45:30.5"],
      ["datetime2(3)", "2024-03-10 12:30:00.500", "2024-03-10 12:30:00.500"],
      ["datetimeoffset(0)", "2024-03-10 12:30:00 +05:30", "2024-03-10T07:00:00.000Z"],
      ["varbinary(9)", Buffer.from([1, 2]), "<2 bytes>"],
    ];
    const { connection } = await source({
      answers: always({
        columns: [{ name: "v", type: "sql_variant" }],
        rows: [...held.map(([variant, value]) => [{ variant, value }]), [null]],
      }),
    });
    const handle = await connection.run(sql("SELECT v FROM t"), options());
    expect(handle.columns).toEqual([
      { name: "v", databaseType: "sql_variant", baseType: "unknown" },
    ]);
    expect(await rowsOf(handle)).toEqual([...held.map(([, , shown]) => [shown]), [null]]);
  });

  it("sends each kind of value in the type it is declared as, and declares a statement as it was described", async () => {
    const { standIn, connection } = await source({
      answers: always({ columns: [{ name: "a", type: "int" }], rows: [[1]] }),
    });
    const values: [kind: ParamKind, given: string | number | boolean | null, sent: unknown][] = [
      ["integer", 5, 5],
      ["integer", "9007199254740993", 9007199254740993n],
      ["integer", null, null],
      ["number", 1.5, 1.5],
      ["exact", "-0.0001", "-0.0001"],
      ["boolean", false, false],
      ["text", "é'; DROP TABLE t --", "é'; DROP TABLE t --"],
      ["text", "x".repeat(4001), "x".repeat(4001)],
      ["date", "2024-01-02", "2024-01-02"],
      ["zone", "0a0b", Buffer.from([10, 11])],
      ["zone", "00".repeat(8001), Buffer.alloc(8001)],
    ];
    const text = `SELECT ${values.map((_, index) => `@p${index + 1}`).join(", ")}, @@SPID`;
    const run = {
      kind: "sql" as const,
      text,
      params: values.map(([, given]) => given),
      kinds: values.map(([kind]) => kind),
    };
    // The stand-in refuses a value not declared, not given, or of another type than declared.
    expect(await rowsOf(await connection.run(run, options()))).toEqual([[1]]);
    const [described, ran] = standIn.asked.filter((each) => each.text === text);
    expect([described?.kind, ran?.kind]).toEqual(["describe", "statement"]);
    expect([...(ran?.values.values() ?? [])]).toEqual(values.map(([, , sent]) => sent));
    expect(described?.declared).toBe(
      "@p1 int, @p2 bigint, @p3 int, @p4 float, @p5 nvarchar(4000), @p6 bit, @p7 nvarchar(4000), @p8 nvarchar(max), @p9 nvarchar(4000), @p10 varbinary(8000), @p11 varbinary(max)",
    );
    expect(ran?.declared?.replace(/\s+/g, " ")).toBe(described?.declared);

    const missing = await failure(connection.run({ ...run, text: "SELECT @p1, @p12" }, options()));
    expect(missing.details).toMatchObject({ databaseCode: "137" });
  });

  const PRICES: readonly TdsColumn[] = [
    { name: "cost", type: "decimal(10,2)" },
    { name: "price", type: "decimal(10,2)" },
  ];
  it.each<[string, readonly TdsColumn[], TdsValue[]]>([
    [
      "in another order",
      [
        { name: "price", type: "decimal(10,2)" },
        { name: "cost", type: "decimal(10,2)" },
      ],
      ["20", "10"],
    ],
    [
      "with more decimal places",
      [
        { name: "cost", type: "decimal(10,4)" },
        { name: "price", type: "decimal(10,2)" },
      ],
      ["1.2345", "10"],
    ],
    [
      "of another type",
      [
        { name: "cost", type: "float" },
        { name: "price", type: "decimal(10,2)" },
      ],
      [1.5, "10"],
    ],
    [
      "with a column renamed",
      [
        { name: "cost", type: "decimal(10,2)" },
        { name: "Price", type: "decimal(10,2)" },
      ],
      ["1", "10"],
    ],
    ["with a column less", [{ name: "cost", type: "decimal(10,2)" }], ["1"]],
    ["with a column more", [...PRICES, { name: "tax", type: "int" }], ["1", "10", 2]],
  ])("shows no row of a result that comes %s than described", async (_, columns, row) => {
    const { connection } = await source({
      answers: ({ text }) =>
        text === "SELECT * FROM prices"
          ? { described: PRICES, columns, rows: Array.from({ length: 5000 }, () => row) }
          : { columns: [{ name: "a", type: "int" }], rows: [[1]] },
    });
    const error = await failure(connection.run(sql("SELECT * FROM prices"), options()));
    expect(error.code).toBe("query-failed");
    expect(error.message).toBe(
      "A table or a view this query reads was changed while it ran. Run it again.",
    );
    // The connection goes on.
    expect(await rowsOf(await connection.run(sql("SELECT 2"), options()))).toEqual([[1]]);
  });

  it("shows no row of a column of a type it does not know, and says which", async () => {
    const { standIn, connection } = await source({
      answers: always({ columns: [{ name: "turn", type: "int" }], rows: [[1]] }),
    });
    const describe = Session.prototype.describe;
    vi.spyOn(Session.prototype, "describe").mockImplementation(async function (
      this: Session,
      ...asked
    ) {
      const columns = await describe.apply(this, asked);
      return columns.map((column) => ({ ...column, systemType: "quaternion(4)" }));
    });
    const error = await failure(connection.run(sql("SELECT turn FROM t"), options()));
    expect(error.code).toBe("unsupported");
    expect(error.message).toBe(
      "Novi cannot read the column “turn”: its type, quaternion(4), is one it does not know. Leave the column out, or convert it to text in a SQL question.",
    );
    expect(standIn.logins).toHaveLength(1);
  });

  it("shows a server's version without the password it was given", async () => {
    const { connection } = await source({ version: `16.0.${PASSWORD}` });
    expect(await connection.test()).toEqual({ version: "SQL Server 2022 (16.0.[hidden])" });
  });

  /** A run's rows by batch, and how they ended. */
  async function batchesOf(handle: RunHandle): Promise<{ batches: number[]; end: RunEnd }> {
    const batches: number[] = [];
    const read = handle.batches[Symbol.asyncIterator]();
    for (;;) {
      const next = await read.next();
      if (next.done) return { batches, end: next.value };
      batches.push(next.value.length);
    }
  }

  it("reads no further than the rows a run may have, and says whether there were more", async () => {
    const { standIn, connection } = await source({
      answers: always({
        columns: [{ name: "n", type: "int" }],
        rows: Array.from({ length: 100 }, (_, index) => [index]),
      }),
    });
    const read = async (maxRows: number) =>
      batchesOf(await connection.run(sql("SELECT n FROM t"), options({ maxRows })));
    const cut = { complete: false, cut: "rows" };
    expect(await read(2)).toEqual({ batches: [2], end: cut });
    expect(await read(99)).toEqual({ batches: [99], end: cut });
    expect(await read(100)).toEqual({ batches: [100], end: { complete: true } });
    expect(await read(101)).toEqual({ batches: [100], end: { complete: true } });
    // Never asked of the server in a setting that changes what else a statement does.
    expect(standIn.asked.filter((each) => /ROWCOUNT/i.test(each.text))).toEqual([]);
  });

  it("stops a statement at the rows a run may have", async () => {
    function* endless(): Generator<TdsValue[]> {
      for (let n = 0; ; n++) yield [n];
    }
    const { standIn, connection } = await source({
      answers: () => ({ columns: [{ name: "n", type: "int" }], rows: endless() }),
    });
    const handle = await connection.run(sql("SELECT n FROM t"), options({ maxRows: 5000 }));
    expect(await batchesOf(handle)).toEqual({
      batches: [2000, 2000, 1000],
      end: { complete: false, cut: "rows" },
    });
    await vi.waitFor(() => expect(standIn.attentions()).toBe(1));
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

  it("refuses a statement that gives a second result", async () => {
    const answer: TdsAnswer = {
      columns: [{ name: "a", type: "int" }],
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

  it("ends the rows at a row of values no setting of the server cuts", async () => {
    const { standIn, connection } = await source({
      answers: always({
        columns: [
          { name: "n", type: "int" },
          { name: "doc", type: "xml" },
        ],
        rows: [
          [1, "<a/>"],
          [2, { repeat: "<a/>", count: 500_000 }],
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

onStandIn("the catalog", () => {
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

  it("names the time a table is kept by: its partitions', else its clustered index's first", async () => {
    const columns = [
      { name: "ID", base: "int" },
      { name: "Sent", base: "date" },
      { name: "Read", base: "datetime2", scale: 3 },
    ];
    const kept = (name: string, by: Partial<StandInTable>): StandInTable => ({
      schema: "dbo",
      name,
      columns,
      ...by,
    });
    const { connection } = await source({
      tables: [
        kept("a", { clustered: ["Sent"], partitionedBy: ["Read"] }),
        kept("b", { clustered: ["ID", "Read", "Sent"], partitionedBy: ["ID"] }),
        kept("c", { key: { columns: ["Sent", "ID"], clustered: true } }),
        // An index beside the table says nothing of how its rows are kept.
        kept("d", { key: { columns: ["Sent"], clustered: false } }),
        kept("e", {}),
      ],
    });
    const tables = await listed(connection);
    expect(tables.map(({ mainTime }) => mainTime)).toEqual(["Read", "Read", "Sent", null, null]);
  });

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
    expect(orders?.mainTime).toBe("Placed");
    // A key of two columns is left out; one never checked is not called enforced.
    expect(orders?.foreignKeys).toEqual([
      {
        column: "CustomerID",
        references: { schema: "crm", table: "Customers", column: "ID" },
        enforced: false,
      },
    ]);
  });

  it("asks again where the server ended a statement for another, and gives up where it does each time", async () => {
    let ends = 2;
    const { standIn, connection } = await source({
      tables: TABLES,
      answers: ({ text }) =>
        text.startsWith("SELECT c.object_id, c.column_id") && ends-- > 0
          ? { error: { number: 1205, message: "Rerun the transaction." } }
          : null,
    });
    const asked = () =>
      standIn.asked.filter(({ text }) => /sys\.columns AS c\nJOIN/.test(text)).length;
    const tables = await listed(connection);
    expect(tables.find(({ name }) => name === "Orders")?.columns).toHaveLength(10);
    expect(asked()).toBe(3);
    ends = Number.POSITIVE_INFINITY;
    await expect(listed(connection)).rejects.toMatchObject({ details: { databaseCode: "1205" } });
    expect(asked()).toBe(6);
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

  it("holds no more of the catalog than it may, and says to choose schemas", async () => {
    const wide = Array.from({ length: 20 }, (_, table) => ({
      schema: "a",
      name: `t${table}`,
      columns: Array.from({ length: 100 }, (_, index) => ({
        name: `c${index}`,
        base: "int",
        description: "x".repeat(1000),
      })),
    }));
    const holding = async (ownBytes: number) => {
      const { connection } = await source({ tables: wide }, {}, sqlserverContext(), { ownBytes });
      return listed(connection);
    };
    // Two bytes a character, of two thousand columns' comments.
    expect(await holding(6_000_000)).toHaveLength(20);
    const error = await failure(holding(3_000_000));
    expect(error.code).toBe("unsupported");
    expect(error.message).toMatch(/Choose fewer schemas/);
  });

  it("stops when it is told to", async () => {
    const { connection } = await source({ tables: TABLES });
    const controller = new AbortController();
    controller.abort();
    const error = await failure(listed(connection, { signal: controller.signal }));
    expect(error.code).toBe("query-cancelled");
  });
});
