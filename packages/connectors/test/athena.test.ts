import type http from "node:http";
import { inspect } from "node:util";
import { type FormValue, NoviError, type ParamKind } from "@novi/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { signRequest } from "../src/aws/sigv4.ts";
import {
  AthenaFailure,
  AthenaRefusal,
  columnsOf,
  rowOf,
  valueReader,
} from "../src/drivers/athena/answer.ts";
import { athenaError } from "../src/drivers/athena/errors.ts";
import {
  athenaDriver,
  type ConnectContext,
  type Connection,
  type DriverValue,
  type IntrospectedTable,
  type RunOptions,
  type RunRead,
  type SqlParam,
  type StopOutcome,
} from "../src/index.ts";
import { UnreadableAnswer } from "../src/json-rows.ts";
import { athenaSettings } from "./engines/athena.ts";
import { STATEMENTS } from "./engines/trino.ts";
import {
  ATHENA_KEY,
  type AthenaScript,
  AthenaStandIn,
  type AthenaStandInOptions,
  json,
  type ReceivedByAthena,
  refuse,
  type StandInTable,
  type StandInWorkgroup,
  succeed,
} from "./support/athena-standin.ts";
import { contextFor } from "./support/languages.ts";
import { TEST_RUN } from "./support/run-id.ts";
import { ServiceEngine } from "./support/trino-engine.ts";
import { written } from "./support/written.ts";

/**
 * The Athena driver against a stand-in for its API
 * (`support/athena-standin.ts`), written from Athena's API reference and
 * AWS's published model of it: Athena itself has answered none of these
 * cases. The conformance suite runs on the same stand-in
 * (`engines/athena.ts`), and `athena.live.test.ts` on an account where one
 * is named.
 */

let engine: ServiceEngine;
beforeAll(async () => {
  engine = await ServiceEngine.open();
});
afterAll(() => engine.close());

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

/** A stand-in for one test, with a script in its place where given. */
async function standInFor(
  options: AthenaStandInOptions = {},
  script: AthenaScript | null = null,
): Promise<AthenaStandIn> {
  const standIn = new AthenaStandIn({ engine, ...options });
  standIn.script = script;
  await standIn.start();
  open.push(() => standIn.stop());
  return standIn;
}

async function connect(
  standIn: AthenaStandIn,
  extra: Record<string, unknown> = {},
  context: ConnectContext = contextFor("athena"),
): Promise<Connection> {
  const connection = await athenaDriver().connect(
    athenaSettings(standIn.port, extra) as FormValue,
    context,
  );
  open.push(() => connection.close());
  return connection;
}

const run = (
  connection: Connection,
  text: string,
  params: SqlParam[] = [],
  kinds: ParamKind[] = [],
  extra: Partial<RunOptions> = {},
) =>
  connection.run(
    { kind: "sql", text, params, kinds },
    { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 20_000, ...extra },
  );

/** A statement's rows, whole. */
async function rows(...asked: Parameters<typeof run>): Promise<DriverValue[][]> {
  const handle = await run(...asked);
  const read: DriverValue[][] = [];
  for await (const batch of handle.batches) read.push(...batch);
  return read;
}

/** The error a promise rejects with. */
async function failure(work: Promise<unknown>): Promise<NoviError> {
  const error = await work.then(
    () => {
      throw new Error("Expected the work to fail.");
    },
    (reason: unknown) => reason,
  );
  if (!(error instanceof NoviError)) throw error;
  return error;
}

const START = "/query-executions";
const isStart = ({ method, path }: ReceivedByAthena) => method === "POST" && path === START;
const isStop = ({ method, path }: ReceivedByAthena) => method === "POST" && path.endsWith("/stop");
const isResult = ({ path }: ReceivedByAthena) => path.includes("/results?");

/** The queries the stand-in was asked to start, as their bodies say. */
const starts = (standIn: AthenaStandIn): Record<string, unknown>[] =>
  standIn.received.filter(isStart).map(({ body }) => JSON.parse(body));

const stopping = () => {
  const outcomes: Promise<StopOutcome>[] = [];
  return { outcomes, lingering: (stopped: Promise<StopOutcome>) => outcomes.push(stopped) };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A query's state as a script answers it. */
const execution = (
  status: Record<string, unknown>,
  statistics: Record<string, unknown> = {},
  QueryExecutionId = "q1",
) => ({
  QueryExecution: {
    QueryExecutionId,
    StatementType: "DML",
    Status: status,
    Statistics: statistics,
  },
});
const row = (...values: (string | null)[]) => ({
  Data: values.map((value) => (value === null ? {} : { VarCharValue: value })),
});
/** A column as a script describes it, with what else `ColumnInfo` may say of one. */
type Described = [name: string, type: string, rest?: Record<string, unknown>];
const result = (rowsOf: unknown, columns: Described[], next?: string) => ({
  ResultSet: {
    ResultSetMetadata: {
      ColumnInfo: columns.map(([Name, Type, rest]) => ({ Name, Type, ...rest })),
    },
    Rows: rowsOf,
  },
  ...(next === undefined ? {} : { NextToken: next }),
});
const answered = (body: unknown) => (reply: http.ServerResponse) => json(reply, body);

/** A query that starts and has succeeded, whose result `pages` answer in order, the columns' own request first. */
function resulting(...pages: ((reply: http.ServerResponse) => void)[]): AthenaScript {
  let at = 0;
  return (received, reply) => {
    if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
    else if (isResult(received)) (pages[at++] ?? answered({}))(reply);
    else json(reply, execution({ State: "SUCCEEDED" }));
    return true;
  };
}
const ONE: [string, string][] = [["one", "integer"]];

describe("a result's values", () => {
  it.each<[type: string, sent: string, expected: DriverValue, digits?: [number, number]]>([
    ["bigint", "9223372036854775807", "9223372036854775807"],
    ["double", "1.0E10", 1e10],
    ["double", "NaN", Number.NaN],
    ["double", "-Infinity", Number.NEGATIVE_INFINITY],
    ["float", "0.1", Math.fround(0.1)],
    ["decimal", "123456789012345678901234567890.10", "123456789012345678901234567890.10", [38, 2]],
    ["boolean", "true", true],
    ["boolean", "false", false],
    ["varchar", "", ""],
    ["varchar", " a\nb ", " a\nb "],
    ["varbinary", "68 65 6c", { byteLength: 3 }],
    ["varbinary", "ff", { byteLength: 1 }],
    ["varbinary", "", { byteLength: 0 }],
    ["date", "2024-03-10", "2024-03-10"],
    ["time", "13:45:30.000", "13:45:30"],
    ["time", "13:45:30.120", "13:45:30.12"],
    ["timestamp", "2024-03-10 12:30:00.123", "2024-03-10 12:30:00.123"],
    ["timestamp with time zone", "2024-03-10 12:30:00.123 UTC", "2024-03-10 12:30:00.123Z"],
    [
      "timestamp with time zone",
      "2024-07-10 12:30:00.123 America/New_York",
      "2024-07-10 16:30:00.123000+00",
    ],
    ["json", '{"a":  1.0}', '{"a":  1.0}'],
    ["row", "{a=1, b=[x, y]}", "{a=1, b=[x, y]}"],
  ])("%s written %j is read as %j", (Type, sent, expected, digits) => {
    const [Precision, Scale] = digits ?? [0, 0];
    const [column] = columnsOf({
      ResultSet: { ResultSetMetadata: { ColumnInfo: [{ Name: "c", Type, Precision, Scale }] } },
    });
    if (column === undefined) throw new Error("No column.");
    if (digits !== undefined) expect(column.type).toBe(`${Type}(${digits.join(",")})`);
    // What is no JSON is not said to be.
    if (Type === "row") expect(column.baseType).toBe("string");
    expect(valueReader(column)(sent)).toEqual(expected);
  });

  it.each([
    ["boolean", "maybe"],
    ["boolean", ""],
    ["integer", "1.5"],
    ["bigint", ""],
    ["bigint", "0x10"],
    ["double", "one"],
    ["float", ""],
    ["decimal", "1,5"],
    ["date", "10/03/2024"],
    ["time", "noon"],
    ["timestamp", "2024-03-10"],
    ["timestamp with time zone", "2024-03-10 12:30:00.123"],
  ])("%s written %j is refused", (Type, sent) => {
    const [column] = columnsOf({
      ResultSet: { ResultSetMetadata: { ColumnInfo: [{ Name: "c", Type }] } },
    });
    if (column === undefined) throw new Error("No column.");
    expect(() => valueReader(column)(sent)).toThrow(UnreadableAnswer);
  });

  it("are missing where Athena writes nothing, and empty where it writes an empty text", () => {
    expect(rowOf('{"Data":[{"VarCharValue":""},{},{"VarCharValue":"null"}]}')).toEqual([
      "",
      null,
      "null",
    ]);
  });
});

describe("a run", () => {
  it("sends its values beside its statement, in its workgroup and catalog", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn, { outputLocation: "s3://mine/novi/" });
    const text =
      "SELECT CAST(? AS varchar) AS a, CAST(? AS bigint) AS b, CAST(? AS double) AS c, '?' AS d";
    const read = await rows(
      connection,
      `${text};`,
      ["it's", "9223372036854775807", 0.1],
      ["text", "exact", "number"],
    );
    expect(read).toEqual([["it's", "9223372036854775807", 0.1, "?"]]);
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
    const [first, second] = starts(standIn);
    expect(first).toEqual({
      QueryString: text,
      ClientRequestToken: expect.stringMatching(new RegExp(`^novi-run-${TEST_RUN}-[0-9a-f]{32}$`)),
      QueryExecutionContext: { Catalog: "AwsDataCatalog", Database: "shop" },
      WorkGroup: "primary",
      ResultConfiguration: { OutputLocation: "s3://mine/novi/" },
      ExecutionParameters: ["'it''s'", "'9223372036854775807'", "0.1E0"],
    });
    // A list of no parameters is refused, so none is sent; and no two runs share a token.
    expect(second).not.toHaveProperty("ExecutionParameters");
    expect(second?.ClientRequestToken).not.toBe(first?.ClientRequestToken);
    expect(standIn.problems).toEqual([]);
  });

  it("tells the workgroup, catalog, and database as values, and writes them nowhere else", async () => {
    const workgroup = "Data_Analysts-1.eu";
    const name = `a'/../b?c=d; "--`;
    const standIn = await standInFor(
      {},
      resulting(answered(result([], ONE)), answered(result([row("one"), row("1")], ONE))),
    );
    const connection = await connect(standIn, { workgroup, catalog: name, schema: name });
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
    expect(starts(standIn)[0]).toMatchObject({
      QueryString: "SELECT 1 AS one",
      WorkGroup: workgroup,
      QueryExecutionContext: { Catalog: name, Database: name },
    });
    // In a path, a name is one part of it.
    await failure(connection.introspect()[Symbol.asyncIterator]().next());
    expect(standIn.received.map(({ path }) => path)).toContain(
      "/data-catalogs/a%27%2F..%2Fb%3Fc%3Dd%3B%20%22--/databases?MaxResults=50",
    );
  });

  it("refuses a value longer than Athena takes, before it is sent", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const text = "SELECT CAST(? AS varchar) AS a";
    // The quotes round a text count, and a quote inside it twice; a character beyond 16 bits once.
    const longest = "😀".repeat(1022);
    expect(await rows(connection, text, [longest], ["text"])).toEqual([[longest]]);
    for (const long of [`${longest}x`, "'".repeat(512)]) {
      const error = await failure(rows(connection, text, [long], ["text"]));
      expect(error).toMatchObject({ code: "invalid-query" });
      expect(error.message).toMatch(/Shorten the text/);
    }
    expect(starts(standIn)).toHaveLength(1);
    expect(standIn.problems).toEqual([]);
  });

  it("refuses a query longer than Athena takes, before it is sent", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const padded = (text: string, bytes: number, with_ = "x") =>
      `${text} -- ${with_.repeat((bytes - text.length - 4) / Buffer.byteLength(with_))}`;
    const text = "SELECT 1 AS one";
    expect(await rows(connection, padded(text, 262_144))).toEqual([["1"]]);
    // Counted in bytes, as Athena counts them.
    for (const long of [padded(text, 262_145), padded(text, 262_145, "é")]) {
      const error = await failure(rows(connection, long));
      expect(error).toMatchObject({ code: "invalid-query" });
      expect(error.message).toMatch(/longer than Athena takes/);
    }
    expect(starts(standIn)).toHaveLength(1);
    expect(standIn.problems).toEqual([]);
  });

  it("runs on a stand-in that takes no token but those it gave, each for its own pages", async () => {
    const standIn = await standInFor({ listingPage: 1, workgroups: { a: {}, b: {} } });
    const asked = async (path: string[], query: Record<string, string> = {}) => {
      const host = `127.0.0.1:${standIn.port}`;
      const place = { method: "GET", host, region: "eu-west-1", service: "athena" };
      const signed = signRequest(
        { ...place, path, query, headers: {}, body: undefined, now: Date.now() },
        { ...ATHENA_KEY, sessionToken: undefined },
      );
      const answer = await fetch(`http://${host}${signed.path}`, { headers: signed.headers });
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
    };
    const { body } = await asked(["workgroups"]);
    const NextToken = String(body.NextToken);
    expect(await asked(["workgroups"], { NextToken })).toMatchObject({
      status: 200,
      body: { WorkGroups: [{ Name: "b" }] },
    });
    expect(standIn.problems).toEqual([]);
    const databases = ["data-catalogs", "AwsDataCatalog", "databases"];
    for (const [path, token] of [
      [["workgroups"], "at 1"],
      [["workgroups"], `${NextToken}x`],
      [databases, NextToken],
    ] as [string[], string][]) {
      expect(await asked(path, { NextToken: token })).toMatchObject({ status: 400 });
    }
    expect(standIn.problems).toHaveLength(3);
  });

  it("reads a result past its header, page by page, and says what it scanned", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const reported: RunRead[] = [];
    const handle = await run(connection, STATEMENTS.manyRows(2500), [], [], {
      reportRead: (read) => reported.push(read),
    });
    expect(handle.columns).toEqual([
      { name: "x", databaseType: "bigint", baseType: "integer" },
      { name: "label", databaseType: "varchar", baseType: "string" },
    ]);
    expect(handle.engineId).toMatch(/^[0-9a-f-]{36}$/);
    const read: DriverValue[][] = [];
    for await (const batch of handle.batches) read.push(...batch);
    expect(read).toHaveLength(2500);
    expect([read[0], read[2499]]).toEqual([
      ["1", "row 1"],
      ["2500", "row 2500"],
    ]);
    // The columns first, then the header and 2,500 rows, a thousand at a time.
    expect(standIn.received.filter(isResult).map(({ path }) => path.split("?")[1])).toEqual([
      "MaxResults=1",
      "MaxResults=1000",
      // By the tokens Athena gave, as they are: it refuses any other.
      expect.stringMatching(/^MaxResults=1000&NextToken=[\w%]+$/),
      expect.stringMatching(/^MaxResults=1000&NextToken=[\w%]+$/),
    ]);
    // Billed for ten megabytes at least; how many rows that was, Athena does not say.
    const totals = reported.filter((each) => each.final);
    expect(totals).toEqual([
      { rows: null, bytes: expect.any(Number), billedBytes: 10_000_000, final: true },
    ]);
    // Read to its end, it is not stopped.
    expect(standIn.received.some(isStop)).toBe(false);
    expect(standIn.problems).toEqual([]);
  });

  it("reads a first row that reads as the header does, and a statement without a header whole", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    expect(await rows(connection, "SELECT 'a' AS a UNION ALL SELECT 'a' AS a")).toEqual([
      ["a"],
      ["a"],
    ]);
    expect(await rows(connection, "SELECT 1 AS one WHERE false")).toEqual([]);
    const plan = await rows(connection, "EXPLAIN SELECT 1 AS one");
    expect(plan.length).toBeGreaterThan(0);
  });

  it.each<[dpus: number, scanned: number | undefined, kind: string, billed: number | null]>([
    [0, 12_345_678, "DML", 13_000_000],
    [0, 0, "DML", 10_000_000],
    [0, 0, "DDL", 0],
    [4, 12_345_678, "DML", null],
    // Not told is not nothing.
    [0, undefined, "DML", null],
  ])(
    "on %i reserved DPUs, %j bytes of %s are billed as %j",
    async (dpus, scanned, kind, billed) => {
      const answers = resulting(
        answered(result([], ONE)),
        answered(result(kind === "DML" ? [row("one")] : [], ONE)),
      );
      const standIn = await standInFor({}, (received, reply) => {
        if (isStart(received) || isResult(received)) return answers(received, reply);
        json(reply, {
          QueryExecution: {
            QueryExecutionId: "q1",
            StatementType: kind,
            Status: { State: "SUCCEEDED" },
            Statistics: { DataScannedInBytes: scanned, ...(dpus === 0 ? {} : { DpuCount: dpus }) },
          },
        });
        return true;
      });
      const reported: RunRead[] = [];
      await rows(await connect(standIn), "SELECT 1 AS one", [], [], {
        reportRead: (read) => reported.push(read),
      });
      expect(reported).toEqual([
        { rows: null, bytes: scanned ?? null, billedBytes: billed, final: true },
      ]);
    },
  );

  it("stops a query once it has read more than the data source allows", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn, { maxReadGigabytes: 0.001 });
    const { outcomes, lingering } = stopping();
    const error = await failure(rows(connection, STATEMENTS.slowQuery, [], [], { lingering }));
    expect(error).toMatchObject({ code: "query-failed" });
    expect(error.message).toMatch(/reads more data than this data source allows/);
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    expect(standIn.started.map(({ state }) => state)).toEqual(["CANCELLED"]);
  });

  it.each([
    ["at once", []],
    ["after it said nothing of what it had read", [{}, {}]],
  ])(
    "gives no row of a query that had read too much by the time it ended, %s",
    async (_, before: Record<string, unknown>[]) => {
      const told = [...before];
      const standIn = await standInFor({}, (received, reply) => {
        if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
        else if (isResult(received)) json(reply, result([row("one"), row("1")], ONE));
        else {
          const next = told.shift();
          json(
            reply,
            next === undefined
              ? execution({ State: "SUCCEEDED" }, { DataScannedInBytes: 12_500_000 })
              : execution({ State: "RUNNING" }, next),
          );
        }
        return true;
      });
      const connection = await connect(standIn, { maxReadGigabytes: 0.001 });
      const reported: RunRead[] = [];
      const error = await failure(
        rows(connection, "SELECT 1 AS one", [], [], {
          reportRead: (read) => reported.push(read),
        }),
      );
      expect(error.message).toMatch(/reads more data than this data source allows/);
      expect(standIn.received.some(isResult)).toBe(false);
      // It had ended, and is billed for: nothing is left to stop.
      expect(standIn.received.some(isStop)).toBe(false);
      expect(reported).toEqual([
        { rows: null, bytes: 12_500_000, billedBytes: 13_000_000, final: true },
      ]);
    },
  );

  it.each([[undefined], [""], ["SOMETHING_NEW"]])(
    "reads no result of a statement whose kind Athena does not say (%j)",
    async (StatementType) => {
      const standIn = await standInFor({}, (received, reply) => {
        if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
        else if (isResult(received)) json(reply, result([row("one"), row("one")], ONE));
        else {
          const QueryExecution = {
            ...execution({ State: "SUCCEEDED" }).QueryExecution,
            StatementType,
          };
          json(reply, { QueryExecution });
        }
        return true;
      });
      const error = await failure(rows(await connect(standIn), "SELECT 'one' AS one"));
      expect(error).toMatchObject({ code: "datasource-unavailable" });
      expect(error.message).toMatch(/did not say what kind of statement/);
      expect(standIn.received.some(isResult)).toBe(false);
    },
  );

  it("says so where the workgroup's own limit stopped it", async () => {
    const standIn = await standInFor({ workgroups: { primary: { cutoff: 10_000_000 } } });
    const error = await failure(rows(await connect(standIn), STATEMENTS.slowQuery));
    expect(error).toMatchObject({
      code: "query-failed",
      details: { databaseMessage: "Bytes scanned limit was exceeded" },
    });
    expect(error.message).toMatch(/more than its workgroup lets/);
    // It ended by itself: nothing is left to stop.
    expect(standIn.received.some(isStop)).toBe(false);
  });

  it("says where in the text Athena found it wrong, with values beside it too", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    for (const [text, params] of [
      ["SELECT * FROM nowhere", []],
      ["SELECT * FROM nowhere WHERE id = CAST(? AS bigint)", [1]],
    ] as [string, SqlParam[]][]) {
      const error = await failure(rows(connection, text, params, ["integer"]));
      expect(error).toMatchObject({
        code: "query-failed",
        details: {
          databaseCode: "1110",
          databasePosition: 15,
          databasePositionUnit: "character",
        },
      });
      expect(error.details?.databaseMessage).toMatch(/nowhere' does not exist/);
    }
  });

  it("asks how a query is doing ever less often, up to once a second", async () => {
    const asked: number[] = [];
    const standIn = await standInFor({}, (received, reply) => {
      if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
      else if (isStop(received)) succeed(reply);
      else {
        asked.push(Date.now());
        const over = asked.length > 6;
        // Athena may put a query it runs back in its queue.
        const state = over ? "CANCELLED" : asked.length % 2 === 0 ? "QUEUED" : "RUNNING";
        json(reply, execution({ State: state }));
      }
      return true;
    });
    await failure(rows(await connect(standIn), "SELECT 1"));
    // Six pauses, from a tenth of a second on, each half as long again.
    expect(asked).toHaveLength(7);
    expect((asked[6] ?? 0) - (asked[0] ?? 0)).toBeGreaterThan(2000);
  });
});

describe("signing", () => {
  it("takes the access key and a session's token as secrets", () => {
    const controls = athenaDriver().form.sections.flatMap((section) => section.controls);
    const secrets = controls.filter((control) => control.kind === "secret");
    expect(secrets.map((control) => control.key)).toEqual([
      "accessKeyId",
      "secretAccessKey",
      "sessionToken",
    ]);
  });

  it("signs with a session's token, and names in paths as they are", async () => {
    const keys = { ASIASESSION000000001: { secret: "of-the-session", token: "tok/en+of==" } };
    const catalog = "s3tablescatalog/büro (1)";
    const standIn = await standInFor({
      keys,
      catalogs: {
        [catalog]: { shop: [{ Name: "types_demo", Columns: [{ Name: "id", Type: "int" }] }] },
      },
    });
    const connection = await connect(standIn, {
      accessKeyId: "ASIASESSION000000001",
      secretAccessKey: "of-the-session",
      sessionToken: "tok/en+of==",
      catalog,
    });
    await connection.test();
    const listed: IntrospectedTable[] = [];
    for await (const page of connection.introspect()) listed.push(...page);
    expect(listed.map((table) => table.name)).toEqual(["types_demo"]);
    expect(standIn.received.map(({ path }) => path)).toContain(
      "/data-catalogs/s3tablescatalog%2Fb%C3%BCro%20%281%29/databases?MaxResults=50",
    );
    // The secret is what signs, and is in nothing that is sent; every request is signed anew.
    expect(JSON.stringify(standIn.received)).not.toContain("of-the-session");
    expect(standIn.problems).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["no region", { region: "" }, /AWS region/],
    ["a region that is none", { region: "Ireland" }, /as AWS names it/],
    [
      "a region of no known partition",
      { region: "eusc-de-east-1", endpoint: "" },
      /set the endpoint/,
    ],
    ["no key", { accessKeyId: "" }, /access key ID/],
    ["a key that is none", { accessKeyId: "my key" }, /as AWS shows it/],
    ["no secret", { secretAccessKey: "" }, /secret access key/],
    // What is used of a secret is what is saved of it, or it could not be told in what comes back.
    ...["accessKeyId", "secretAccessKey", "sessionToken"].flatMap((key) =>
      [" x", "x ", "x\n", "\r\nx", "\tx", "x\u00a0", " "].map(
        (padded): [string, Record<string, unknown>, RegExp] => [
          `blanks in ${JSON.stringify(padded)} for ${key}`,
          { [key]: padded },
          /without the spaces or line breaks around it/,
        ],
      ),
    ),
    ["a session without its token", { accessKeyId: "ASIASESSION000000001" }, /session token/],
    ["a token of two lines", { sessionToken: "a\r\nb" }, /in one line/],
    ["no workgroup", { workgroup: "" }, /workgroup/],
    ...["not a group", "a/b", "größe", "a'--", "x".repeat(129)].map(
      (workgroup): [string, Record<string, unknown>, RegExp] => [
        `a workgroup named ${workgroup}`,
        { workgroup },
        /workgroup's name as Athena shows it/,
      ],
    ),
    ["no catalog", { catalog: "" }, /data catalog/],
    ...[
      "/tmp/results",
      "s3://",
      "s3:///results/",
      "https://my-bucket.s3.amazonaws.com/",
      "s3://BAD_BUCKET!/path/",
      "s3://My-Bucket/",
      "s3://my_bucket/",
      "s3://ab/",
      `s3://${"a".repeat(64)}/`,
      "s3://-bucket/",
      "s3://bucket-/",
      "s3://my..bucket/",
      "s3://192.168.5.4/",
      "s3://user@bucket/",
      "s3://bucket?x=1",
    ].map((outputLocation): [string, Record<string, unknown>, RegExp] => [
      `results written to ${outputLocation}`,
      { outputLocation },
      /address in Amazon S3/,
    ]),
    ["an endpoint with a path", { endpoint: "https://vpce.example/athena" }, /address alone/],
    ["an endpoint with a user", { endpoint: "https://a:b@vpce.example" }, /address alone/],
    ["an endpoint in the clear", { endpoint: "http://athena.internal" }, /https address/],
    ["an endpoint that is none", { endpoint: "athena" }, /https address/],
    ["a limit that is no number", { maxReadGigabytes: "all" }, /number of gigabytes/],
  ])("refuses %s before it connects", async (_, extra, words) => {
    const connecting = athenaDriver().connect(
      athenaSettings(1, extra) as FormValue,
      contextFor("athena"),
    );
    const error = await failure(connecting);
    expect(error).toMatchObject({ code: "invalid-request" });
    expect(error.message).toMatch(words);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a bucket alone", { outputLocation: "s3://my-bucket" }],
    ["a bucket's name with periods", { outputLocation: "s3://my.bucket.2/athena/novi/" }],
    // Buckets made in us-east-1 before March 2018 may have such names.
    ["an old bucket", { region: "us-east-1", outputLocation: "s3://My_Old_Bucket/athena/" }],
    ["the longest workgroup", { workgroup: `Team_1.a-${"x".repeat(119)}` }],
  ])("takes %s", async (_, extra) => {
    const settings = athenaSettings(1, extra) as FormValue;
    const connection = await athenaDriver().connect(settings, contextFor("athena"));
    await connection.close();
  });

  it.each([
    ["eu-west-1", "athena.eu-west-1.amazonaws.com"],
    ["us-gov-west-1", "athena.us-gov-west-1.amazonaws.com"],
    ["cn-north-1", "athena.cn-north-1.amazonaws.com.cn"],
  ])(
    "asks the endpoint of %s alone, and no address the operator does not allow",
    async (region, host) => {
      const asked: string[] = [];
      const context: ConnectContext = {
        ...contextFor("athena"),
        resolveHost: async (name, port) => {
          asked.push(`${name}:${port}`);
          throw new NoviError("forbidden", "Not from here.");
        },
      };
      const connection = await athenaDriver().connect(
        athenaSettings(1, { region, endpoint: "" }) as FormValue,
        context,
      );
      expect(await failure(connection.test())).toMatchObject({ code: "forbidden" });
      expect(new Set(asked)).toEqual(new Set([`${host}:443`]));
      await connection.close();
    },
  );
});

describe("what a redirect is told", () => {
  const listed = async (connection: Connection) => {
    for await (const _ of connection.introspect());
  };
  const runs = (connection: Connection) =>
    rows(connection, "SELECT 1 AS one", [], [], { timeoutMs: 1000 });

  it.each<[string, (received: ReceivedByAthena) => boolean, (on: Connection) => Promise<unknown>]>([
    ["the start of a query", isStart, runs],
    ["how a query is doing", ({ path }) => /^\/query-executions\/[^/]+$/.test(path), runs],
    ["a page of a result", isResult, runs],
    ["the workgroup", ({ path }) => path.startsWith("/workgroups/"), (on) => on.test()],
    ["a listing", ({ path }) => path.startsWith("/data-catalogs/"), listed],
  ])(
    "sends nothing it signed for %s to where it points",
    async (_, redirected, work) => {
      const other = await standInFor();
      for (const code of [301, 302, 303, 307, 308]) {
        const standIn = await standInFor({}, (received, reply) => {
          if (!redirected(received)) return false;
          const { path } = received;
          reply.writeHead(code, { Location: `http://127.0.0.1:${other.port}${path}` }).end();
          return true;
        });
        const error = await failure(work(await connect(standIn)));
        expect(error).toMatchObject({ code: "datasource-unavailable" });
        expect(error.message).toMatch(/another address/);
      }
      expect(other.received).toEqual([]);
    },
    30_000,
  );

  it.each([307, 308])(
    "sends nothing it signed for a stop to where it points (%i), and says the stop is not confirmed",
    async (code) => {
      const other = await standInFor();
      let signed = "";
      const standIn = await standInFor({}, (received, reply) => {
        if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
        else if (isStop(received)) {
          signed = String(received.headers.authorization);
          const Location = `http://127.0.0.1:${other.port}${received.path}`;
          reply.writeHead(code, { Location }).end();
        } else json(reply, execution({ State: "RUNNING" }));
        return true;
      });
      const connection = await connect(standIn);
      const { outcomes, lingering } = stopping();
      const error = await failure(
        run(connection, "SELECT 1 AS one", [], [], { lingering, timeoutMs: 1000 }),
      );
      expect(error).toMatchObject({ code: "query-timeout" });
      const [outcome] = await Promise.all(outcomes);
      expect(outcome).toMatchObject({ confirmed: false });
      expect(outcome?.confirmed === false && outcome.reason).toMatch(
        /refused the request to stop the query.*time limit had passed/,
      );
      expect(other.received).toEqual([]);
      const signature = /Signature=([0-9a-f]{64})/.exec(signed)?.[1] ?? "none";
      expect(signature).toHaveLength(64);
      const shown = inspect([error, outcome], { depth: null });
      const { accessKeyId, secretAccessKey } = ATHENA_KEY;
      for (const kept of [accessKeyId, secretAccessKey, signature]) {
        expect(shown).not.toContain(kept);
      }
    },
  );
});

describe("what Athena answers", () => {
  /** What a run on a stand-in with this script ends with. */
  const ending = async (script: AthenaScript, extra: Partial<RunOptions> = {}) => {
    const standIn = await standInFor({}, script);
    const connection = await connect(standIn);
    return failure(rows(connection, "SELECT 1 AS one", [], [], extra));
  };

  it("asks again where it is asked too often or is busy, and starts one query", async () => {
    let asked = 0;
    const standIn = await standInFor({}, (_, reply) => {
      // Two requests refused before each that is answered.
      asked += 1;
      if (asked % 3 === 1) refuse(reply, "ThrottlingException", "Rate exceeded");
      else if (asked % 3 === 2) refuse(reply, "InternalServerException", "Try again", 500);
      else return false;
      return true;
    });
    expect(await rows(await connect(standIn), "SELECT 1 AS one")).toEqual([["1"]]);
    const sent = starts(standIn);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((each) => each.ClientRequestToken)).size).toBe(1);
    expect(standIn.started).toHaveLength(1);
    expect(standIn.problems).toEqual([]);
  });

  it("starts one query though the answer to its start was lost", async () => {
    let lost = false;
    const standIn = await standInFor();
    const { port } = standIn;
    standIn.script = async (received, reply) => {
      if (!isStart(received) || lost) return false;
      lost = true;
      // It arrives, and its answer does not: the same request again, whose answer is thrown away.
      const signed = Object.entries(received.headers).flatMap(([name, value]) =>
        /^(?:x-amz-|authorization$|content-type$)/.test(name)
          ? [[name, String(value)] as [string, string]]
          : [],
      );
      await fetch(`http://127.0.0.1:${port}${received.path}`, {
        method: "POST",
        headers: signed,
        body: received.body,
      });
      reply.destroy();
      return true;
    };
    expect(await rows(await connect(standIn), "SELECT 1 AS one")).toEqual([["1"]]);
    expect(starts(standIn)).toHaveLength(3);
    expect(standIn.started).toHaveLength(1);
  });

  const refused = (type: string, message: string, status?: number): AthenaScript => {
    return (_, reply) => {
      refuse(reply, type, message, status);
      return true;
    };
  };

  it.each<[type: string, message: string, status: number, code: string, words: RegExp]>([
    ["AccessDeniedException", "User: … is not authorized", 400, "forbidden", /athena:StartQuery/],
    ["UnrecognizedClientException", "no", 400, "datasource-unavailable", /did not recognize/],
    ["ExpiredTokenException", "no", 403, "datasource-unavailable", /have expired/],
    [
      "InvalidSignatureException",
      "Signature expired: 20261224T200000Z is now earlier than …",
      403,
      "datasource-unavailable",
      /clock of Novi's server/,
    ],
    ["OptInRequired", "no", 403, "datasource-unavailable", /does not have Athena in eu-west-1/],
    ["UnknownOperationException", "no", 404, "datasource-unavailable", /endpoint does not answer/],
    [
      "InvalidRequestException",
      "No output location provided.",
      400,
      "datasource-unavailable",
      /nowhere to write its results/,
    ],
    [
      "InvalidRequestException",
      "Unable to verify/create output bucket mine",
      400,
      "datasource-unavailable",
      /may not write there/,
    ],
    [
      "InvalidRequestException",
      "WorkGroup primary is disabled.",
      400,
      "datasource-unavailable",
      /takes no queries/,
    ],
    ["InvalidRequestException", "line 1:8: mismatched input", 400, "query-failed", /could not run/],
  ])("%s (%s) in words a person can act on", async (type, message, status, code, words) => {
    const error = await ending(refused(type, message, status));
    expect(error).toMatchObject({ code });
    expect(error.message).toMatch(words);
  });

  it("tells a refusal's type wherever REST JSON puts it", async () => {
    const types = [
      ({ reply }: { reply: http.ServerResponse }) =>
        reply
          .writeHead(400, {
            "X-Amzn-ErrorType": "AccessDeniedException:http://internal.amazon.com/coral/",
          })
          .end("{}"),
      ({ reply }: { reply: http.ServerResponse }) =>
        reply.writeHead(400).end('{"__type":"com.amazonaws.athena#AccessDeniedException"}'),
      ({ reply }: { reply: http.ServerResponse }) =>
        reply.writeHead(400).end('{"code":"AccessDeniedException","message":"no"}'),
    ];
    for (const answer of types) {
      const error = await ending((_, reply) => {
        answer({ reply });
        return true;
      });
      expect(error).toMatchObject({ code: "forbidden" });
    }
  });

  it("says that the account runs as many queries as it may, once it has waited", async () => {
    let asked = 0;
    const error = await ending((_, reply) => {
      asked += 1;
      refuse(reply, "TooManyRequestsException", "You have exceeded the limit", 400, {
        Reason: "CONCURRENT_QUERY_LIMIT_EXCEEDED",
      });
      return true;
    });
    expect(asked).toBe(8);
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(error.message).toMatch(/as many Athena queries as it may/);
  }, 30_000);

  it.each<[string, (reply: http.ServerResponse) => void, RegExp]>([
    [
      "a redirect",
      (reply) => reply.writeHead(302, { Location: "https://login.example.com/" }).end(),
      /another address/,
    ],
    ["a page of HTML", (reply) => reply.writeHead(200).end("<html>Hello</html>"), /could not read/],
    ["an answer cut short", (reply) => reply.writeHead(200).end('{"QueryExe'), /could not read/],
    ["an answer without an id", (reply) => json(reply, {}), /could not read/],
  ])("refuses %s", async (_, answer, words) => {
    const error = await ending(
      (received, reply) => {
        if (!isStart(received)) return false;
        answer(reply);
        return true;
      },
      { timeoutMs: 1000 },
    );
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(error.message).toMatch(words);
  });

  it.each<[string, AthenaScript]>([
    [
      "columns without types",
      resulting(answered({ ResultSet: { ResultSetMetadata: { ColumnInfo: [{ Name: "a" }] } } })),
    ],
    [
      "a result without its header",
      resulting(answered(result([], ONE)), answered(result([row("1")], ONE))),
    ],
    [
      "a row of two values",
      resulting(answered(result([], ONE)), answered(result([row("one"), row("1", "2")], ONE))),
    ],
    [
      "a row that is no list",
      resulting(answered(result([], ONE)), answered(result([row("one"), { Data: "1" }], ONE))),
    ],
    ...[[], null, "1", { VarCharValue: null }, { VarCharValue: 1 }, { BigIntValue: "1" }].map(
      (datum): [string, AthenaScript] => [
        `a value given as ${JSON.stringify(datum)}`,
        resulting(
          answered(result([], ONE)),
          answered(result([row("one"), { Data: [datum] }], ONE)),
        ),
      ],
    ),
    ...(
      [
        ["another name", [["other", "integer"]]],
        ["another type", [["one", "varchar"]]],
        ["one column more", [...ONE, ["two", "integer"]]],
        ["another number of digits", [["one", "integer", { Precision: 19 }]]],
        ["another label", [["one", "integer", { Label: "two" }]]],
      ] as [string, Described[]][]
    ).map(([what, columns]): [string, AthenaScript] => [
      `a page that describes other columns than the result's: ${what}`,
      resulting(
        answered(result([], ONE)),
        answered(result([row("one"), row("1")], ONE, "next")),
        answered(result([row("2")], columns)),
      ),
    ]),
    [
      "columns that differ after the rows",
      resulting(
        answered(result([], ONE)),
        answered({
          ResultSet: {
            Rows: [row("one"), row("1")],
            ResultSetMetadata: { ColumnInfo: [{ Name: "other", Type: "integer" }] },
          },
        }),
      ),
    ],
    [
      "a page that names itself as the next",
      resulting(
        answered(result([], ONE)),
        answered(result([row("one")], ONE, "again")),
        answered(result([row("1")], ONE, "again")),
      ),
    ],
    [
      "a page that names an earlier one as the next",
      resulting(
        answered(result([], ONE)),
        answered(result([row("one")], ONE, "a")),
        answered(result([row("1")], ONE, "b")),
        answered(result([row("2")], ONE, "a")),
      ),
    ],
    [
      "a page that names the next by what is no token",
      resulting(
        answered(result([], ONE)),
        answered({ ...result([row("one"), row("1")], ONE), NextToken: 2 }),
      ),
    ],
    ["an answer without a result", resulting(answered({}), answered({}))],
    // Every key is there, and the object they are looked for in is not.
    ...[
      { ResultSet: [result([row("one"), row("1")], ONE).ResultSet] },
      [result([row("one"), row("1")], ONE)],
    ].map((wrapped, at): [string, AthenaScript] => [
      `a result in a list (${at})`,
      resulting(answered(result([], ONE)), answered(wrapped)),
    ]),
    ["a result without its columns", resulting(answered({ ResultSet: { Rows: [] } }))],
    ["a page without a result", resulting(answered(result([], ONE)), answered({ UpdateCount: 0 }))],
    [
      "a page without a list of rows",
      resulting(answered(result([], ONE)), answered(result(undefined, ONE))),
    ],
    [
      "a later page without a result",
      resulting(
        answered(result([], ONE)),
        answered(result([row("one"), row("1")], ONE, "next")),
        answered({}),
      ),
    ],
    [
      "a value that is not of its column's type",
      resulting(answered(result([], ONE)), answered(result([row("one"), row("maybe")], ONE))),
    ],
  ])("refuses %s", async (_, script) => {
    const error = await ending(script);
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(error.message).toMatch(/could not read what was answered/);
  });

  it.each([
    ["another query's", { QueryExecutionId: "q2" }],
    ["one of no query", { QueryExecutionId: undefined }],
  ])("takes no answer for its query's that is %s, be it asked for or stopped", async (_, id) => {
    const reads: RunRead[] = [];
    let asked = 0;
    const standIn = await standInFor({}, (received, reply) => {
      if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
      else if (isStop(received)) succeed(reply);
      else {
        asked += 1;
        const { QueryExecution } = execution(
          { State: "SUCCEEDED" },
          { DataScannedInBytes: 12_500_000 },
        );
        json(reply, { QueryExecution: { ...QueryExecution, ...id } });
      }
      return true;
    });
    const { outcomes, lingering } = stopping();
    const work = rows(await connect(standIn), "SELECT 1 AS one", [], [], {
      lingering,
      timeoutMs: 500,
      reportRead: (read) => reads.push(read),
    });
    const error = await failure(work);
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(error.message).toMatch(/of another query/);
    expect(await Promise.all(outcomes)).toMatchObject([{ confirmed: false }]);
    // Once for the run, and once for the stop: nothing it said was reported or read.
    expect(asked).toBe(2);
    expect(reads).toEqual([]);
    expect(standIn.received.some(isResult)).toBe(false);
  });

  it("ends a result whose connection closed among its rows with an error, never as if whole", async () => {
    const error = await ending(
      resulting(answered(result([], ONE)), (reply) => {
        reply.writeHead(200, { "Content-Length": "100000" });
        const rows = [row("one"), row("1")].map((each) => JSON.stringify(each)).join(",");
        reply.write(`{"ResultSet":{"Rows":[${rows}`);
        setTimeout(() => reply.destroy(), 50);
      }),
    );
    expect(error).toMatchObject({ code: "query-failed" });
    expect(error.message).toMatch(/closed before the end/);
  });

  it.each<[type: number | undefined, message: string, code: string, words: RegExp]>([
    [
      3,
      "Query exhausted resources at this scale factor",
      "query-failed",
      /ran out of the resources/,
    ],
    [210, "Query timeout", "query-timeout", /account's own time limit/],
    [402, "Access denied when writing output", "datasource-unavailable", /may not write there/],
    [401, "Could not write", "datasource-unavailable", /nowhere to write/],
    [1401, "Rate exceeded", "query-failed", /slowed this query's reads down/],
    [1500, "no", "forbidden", /AWS Glue or Lake Formation/],
    [1501, "no", "forbidden", /Amazon S3 where the table's files are/],
    [
      undefined,
      "Insufficient Lake Formation permission(s) on orders",
      "forbidden",
      /may not read this/,
    ],
    [
      1100,
      "CONSTRAINT_VIOLATION: For the injected projected partition column day, the WHERE clause must contain only static equality conditions",
      "query-failed",
      /filter that names one value/,
    ],
    [1001, "DIVISION_BY_ZERO: Division by zero", "query-failed", /could not run this query/],
    [undefined, "GENERIC_INTERNAL_ERROR: no", "query-failed", /could not run this query/],
  ])("a query failed with %s (%s) as %s", async (ErrorType, message, code, words) => {
    const error = await ending((received, reply) => {
      if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
      else {
        json(
          reply,
          execution({
            State: "FAILED",
            StateChangeReason: message,
            AthenaError: { ErrorCategory: 2, ...(ErrorType === undefined ? {} : { ErrorType }) },
          }),
        );
      }
      return true;
    });
    expect(error).toMatchObject({ code });
    expect(error.message).toMatch(words);
  });

  it("keeps the secrets out of every error, whatever AWS says of them", () => {
    const source = {
      host: "h",
      port: 443,
      region: "eu-west-1",
      catalog: "c",
      workgroup: "w",
      secrets: ["hunter2-long", "session-token-1"],
    };
    const said = "given hunter2-long and session-token-1";
    const refusal = (type: string, operation = "StartQueryExecution", status = 400) =>
      new AthenaRefusal({ status, type, operation }, said);
    for (const error of [
      new AthenaFailure("FAILED", said, null),
      new AthenaFailure("FAILED", said, 1500),
      new AthenaFailure("CANCELLED", said, null),
      refusal("AccessDeniedException"),
      refusal("InvalidRequestException"),
      refusal("MetadataException", "ListDatabases"),
      refusal("SomethingNew", "GetQueryResults"),
      new Error(said),
    ]) {
      const shown = JSON.stringify((athenaError(error, source) as NoviError).toBody());
      expect(shown).toContain("[hidden]");
      expect(shown).not.toMatch(/hunter2|session-token/);
    }
  });

  it.each(["SignatureDoesNotMatch", "UnrecognizedClientException", "SomethingNew", ""])(
    "keeps the key, its token, and the signature out of an error that repeats the request (%s)",
    async (type) => {
      const session = { accessKeyId: "ASIASESSION000000001", sessionToken: "tok/en+of==" };
      let given = "";
      const standIn = await standInFor({}, (received, reply) => {
        if (!isStart(received)) return false;
        given = String(received.headers.authorization);
        const said = `Not this: ${given}, x-amz-security-token:${session.sessionToken}`;
        if (type === "") reply.writeHead(400).end(said);
        else refuse(reply, type, said);
        return true;
      });
      const connection = await connect(standIn, session);
      const shown = JSON.stringify((await failure(rows(connection, "SELECT 1 AS one"))).toBody());
      const signature = /Signature=([0-9a-f]{64})/.exec(given)?.[1] ?? "none";
      expect(signature).toHaveLength(64);
      for (const kept of [session.accessKeyId, session.sessionToken, signature]) {
        expect(shown).not.toContain(kept);
      }
    },
  );
});

describe("a secret", () => {
  it("is in no error, stop, or line, wherever in its answers Athena repeats it", async () => {
    const session = {
      accessKeyId: "ASIASESSION000000001",
      secretAccessKey: "of-the-session",
      sessionToken: "tok/en+of==",
    };
    const held = Object.values(session);
    const said = held.join(" ");
    /** Answers with a refusal that repeats the secrets in every place REST JSON has. */
    const refusing =
      (type: string, code = 400) =>
      (reply: http.ServerResponse) => {
        reply
          .writeHead(code, { "x-amzn-errortype": type, "x-amzn-RequestId": said, Location: said })
          .end(JSON.stringify({ __type: said, code: said, Message: said, message: said }));
      };
    /** The same with its type in the body alone. */
    const inBody = (reply: http.ServerResponse) =>
      reply.writeHead(400).end(JSON.stringify({ __type: said, code: said, message: said }));
    const always =
      (answer: (reply: http.ServerResponse) => void): AthenaScript =>
      (_, reply) => {
        answer(reply);
        return true;
      };
    const failing =
      (ErrorType?: number, State = "FAILED"): AthenaScript =>
      ({ path }, reply) => {
        const AthenaError = { ErrorCategory: said, ErrorType, ErrorMessage: said };
        if (path === START) json(reply, { QueryExecutionId: "q1" });
        else json(reply, execution({ State, StateChangeReason: said, AthenaError }));
        return true;
      };
    const versioned =
      (EffectiveEngineVersion: string): AthenaScript =>
      ({ path }, reply) => {
        if (!path.startsWith("/workgroups/")) return false;
        const Configuration = { EngineVersion: { EffectiveEngineVersion } };
        json(reply, { WorkGroup: { Name: said, State: said, Configuration } });
        return true;
      };
    const ask = (on: Connection) => rows(on, "SELECT 1 AS one");
    const test = (on: Connection) => on.test();
    const list = async (on: Connection) => {
      for await (const _ of on.introspect());
    };
    const answers: [AthenaScript, (on: Connection) => Promise<unknown>][] = [
      [always(refusing(said)), ask],
      [always(inBody), ask],
      [always(refusing(said)), test],
      [always(refusing(said)), list],
      ...["AccessDeniedException", "InvalidRequestException", "MetadataException"].flatMap(
        (type): typeof answers => [
          [always(refusing(type)), ask],
          [always(refusing(type)), test],
          [always(refusing(type)), list],
        ],
      ),
      [always(refusing("ExpiredTokenException", 403)), ask],
      [always(refusing(said, 302)), ask],
      [always((reply) => reply.writeHead(400).end(said)), ask],
      [always((reply) => reply.writeHead(200).end(said)), ask],
      ...[undefined, 3, 210, 402, 1401, 1500].map((type): (typeof answers)[number] => [
        failing(type),
        ask,
      ]),
      [failing(undefined, "CANCELLED"), ask],
      [resulting(answered(result([], ONE)), answered(result([row(said)], ONE))), ask],
      [resulting(answered(result([], ONE)), answered(result([row("one"), row(said)], ONE))), ask],
      [versioned(said), test],
      [versioned(`Athena engine version 2 ${said}`), test],
    ];
    const shown: unknown[] = [];
    const lines = await written(contextFor("athena"), async (heard) => {
      for (const [script, work] of answers) {
        const connection = await connect(await standInFor({}, script), session, heard);
        shown.push(await failure(work(connection)));
      }
      // What answers a stop: its refusal, and then how the query is doing.
      for (const asked of [
        execution({ State: said, StateChangeReason: said }),
        { QueryExecution: { QueryExecutionId: "q1", Status: { StateChangeReason: said } } },
      ]) {
        const standIn = await standInFor({}, (received, reply) => {
          if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
          else if (isStop(received)) refusing(said)(reply);
          else if (standIn.received.some(isStop)) json(reply, asked);
          else json(reply, execution({ State: "RUNNING" }));
          return true;
        });
        const connection = await connect(standIn, session, heard);
        const { outcomes, lingering } = stopping();
        await failure(rows(connection, "SELECT 1", [], [], { lingering, timeoutMs: 300 }));
        const [outcome] = await Promise.all(outcomes);
        expect(outcome).toMatchObject({ confirmed: false });
        shown.push(outcome);
      }
    });
    expect(shown).toHaveLength(answers.length + 2);
    const all = inspect(shown, { depth: null });
    expect(all).toContain("[hidden]");
    for (const kept of held) expect(all).not.toContain(kept);
    expect(lines).toEqual([]);
  }, 60_000);
});

describe("what is written", () => {
  it("is no line of a run, be it answered, refused, or cut off", async () => {
    const session = {
      accessKeyId: "ASIASESSION000000001",
      secretAccessKey: "of-the-session",
      sessionToken: "tok/en+of==",
    };
    const { accessKeyId, secretAccessKey: secret, sessionToken: token } = session;
    const standIn = await standInFor({ keys: { [accessKeyId]: { secret, token } } });
    const lines = await written(contextFor("athena"), async (heard) => {
      const connection = await connect(standIn, session, heard);
      const ask = () =>
        rows(connection, "SELECT CAST(? AS varchar) AS a", ["a bound value"], ["text"]);
      expect(await ask()).toEqual([["a bound value"]]);
      let signed = "";
      standIn.script = (received, reply) => {
        signed = String(received.headers.authorization);
        const said = `Not this: ${signed}, ${secret}, x-amz-security-token:${token}`;
        refuse(reply, "InvalidRequestException", said);
        return true;
      };
      const refused = await failure(ask());
      standIn.script = resulting(answered(result([], [["a", "varchar"]])), (reply) => {
        reply.writeHead(200, { "Content-Length": "100000" });
        const sent = [row("a"), row("a row")].map((each) => JSON.stringify(each)).join(",");
        reply.write(`{"ResultSet":{"Rows":[${sent}`);
        setTimeout(() => reply.destroy(), 50);
      });
      const cut = await failure(ask());
      expect(cut.message).toMatch(/closed before the end/);
      const signature = /Signature=([0-9a-f]{64})/.exec(signed)?.[1] ?? "none";
      expect(signature).toHaveLength(64);
      // The server may write an error it is given into its own log, whole.
      const shown = inspect([refused, cut], { depth: null });
      expect(shown).toContain("Not this");
      for (const kept of [accessKeyId, secret, token, signature]) {
        expect(shown).not.toContain(kept);
      }
      await connection.close();
    });
    expect(lines).toEqual([]);
  });
});

describe("a stop", () => {
  it("is confirmed once Athena says the query ended", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const controller = new AbortController();
    const { outcomes, lingering } = stopping();
    const running = run(connection, STATEMENTS.slowQuery, [], [], {
      signal: controller.signal,
      lingering,
    });
    running.catch(() => undefined);
    while (standIn.running(`novi-run-${TEST_RUN}`) === null) await sleep(10);
    controller.abort();
    expect(await failure(running)).toMatchObject({ code: "query-cancelled" });
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    expect(standIn.running(`novi-run-${TEST_RUN}`)).toBeNull();
    expect(standIn.problems).toEqual([]);
  });

  it("finds and stops a query whose start was not yet answered", async () => {
    const standIn = await standInFor();
    const controller = new AbortController();
    standIn.script = async (received) => {
      if (isStart(received)) {
        controller.abort();
        await sleep(200);
      }
      return false;
    };
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    const running = run(connection, STATEMENTS.slowQuery, [], [], {
      signal: controller.signal,
      lingering,
    });
    expect(await failure(running)).toMatchObject({ code: "query-cancelled" });
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    expect(standIn.started.map(({ state }) => state)).toEqual(["CANCELLED"]);
  });

  it("has nothing to stop where the start was refused, and does not ask again for it", async () => {
    const controller = new AbortController();
    const standIn = await standInFor({}, (_, reply) => {
      controller.abort();
      refuse(reply, "TooManyRequestsException", "no");
      return true;
    });
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    const running = run(connection, "SELECT 1", [], [], { signal: controller.signal, lingering });
    expect(await failure(running)).toMatchObject({ code: "query-cancelled" });
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    expect(standIn.received).toHaveLength(1);
  });

  it("is not confirmed where Athena failed at the start, and may have started the query", async () => {
    const standIn = await standInFor({}, (_, reply) => {
      refuse(reply, "InternalServerException", "Try again", 500);
      return true;
    });
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    const started = Date.now();
    await failure(rows(connection, "SELECT 1", [], [], { lingering, timeoutMs: 500 }));
    const [outcome] = await Promise.all(outcomes);
    expect(outcome).toMatchObject({ confirmed: false });
    expect(outcome?.confirmed === false && outcome.reason).toMatch(/whether it had started/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2400);
  }, 20_000);

  it("is confirmed where the query ended by itself meanwhile, though Athena refused the stop", async () => {
    let asked = 0;
    const standIn = await standInFor({}, (received, reply) => {
      if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
      else if (isStop(received)) refuse(reply, "InvalidRequestException", "It has ended");
      else json(reply, execution({ State: asked++ === 0 ? "RUNNING" : "SUCCEEDED" }));
      return true;
    });
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    await failure(rows(connection, "SELECT 1", [], [], { lingering, timeoutMs: 50 }));
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
  });

  it.each([0, 1, 4])(
    "is confirmed by a query that says %i times more that it runs, once asked to stop",
    async (stopsAfter) => {
      const standIn = await standInFor({ stopsAfter });
      const connection = await connect(standIn);
      const controller = new AbortController();
      const { outcomes, lingering } = stopping();
      const { signal } = controller;
      const running = run(connection, STATEMENTS.slowQuery, [], [], { signal, lingering });
      running.catch(() => undefined);
      while (standIn.running(`novi-run-${TEST_RUN}`) === null) await sleep(10);
      controller.abort();
      await failure(running);
      expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
      expect(standIn.started.map(({ state }) => state)).toEqual(["CANCELLED"]);
      // Asked to stop once, and then only how it is doing: the empty answer is no failure.
      const asked = standIn.received.slice(standIn.received.findIndex(isStop));
      expect(asked.map(({ method }) => method)).toEqual([
        "POST",
        ...Array.from({ length: stopsAfter + 1 }, () => "GET"),
      ]);
    },
  );

  it("goes by how the query is doing, whatever the answer to its stop holds", async () => {
    for (const answer of ["", "{}", "<html>"]) {
      let polls = 0;
      const standIn = await standInFor({}, (received, reply) => {
        if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
        else if (isStop(received)) reply.writeHead(200).end(answer);
        else {
          if (standIn.received.some(isStop)) polls += 1;
          json(reply, execution({ State: polls > 2 ? "CANCELLED" : "RUNNING" }));
        }
        return true;
      });
      const connection = await connect(standIn);
      const { outcomes, lingering } = stopping();
      await failure(rows(connection, "SELECT 1", [], [], { lingering, timeoutMs: 50 }));
      expect(await Promise.all(outcomes), answer).toEqual([{ confirmed: true }]);
      expect(polls, answer).toBe(3);
    }
  });

  it("says why it is not confirmed, once the run's own time has passed", async () => {
    const standIn = await standInFor({}, (received, reply) => {
      if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
      else if (isStop(received)) refuse(reply, "AccessDeniedException", "no");
      else json(reply, execution({ State: "RUNNING" }));
      return true;
    });
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    const started = Date.now();
    await failure(rows(connection, "SELECT 1", [], [], { lingering, timeoutMs: 100 }));
    const [outcome] = await Promise.all(outcomes);
    expect(outcome).toMatchObject({ confirmed: false });
    expect(outcome?.confirmed === false && outcome.reason).toMatch(
      /refused the request to stop the query.*no time limit/,
    );
    // The run's limit and its margin.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
  });

  it("closes a result that is no longer read, so the next has its connection", async () => {
    const standIn = await standInFor();
    // One connection for results.
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    const handle = await run(connection, STATEMENTS.wideRows(500, 20_000), [], [], { lingering });
    await handle.batches[Symbol.asyncIterator]().return?.();
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
    // The query had ended: Athena is asked to stop nothing.
    expect(standIn.received.some(isStop)).toBe(false);
  });

  it("is heard out when the data source closes, a query's start too", async () => {
    const standIn = await standInFor();
    const arrived = new Promise<void>((resolve) => {
      standIn.script = async (received) => {
        if (isStart(received)) {
          resolve();
          await sleep(200);
        }
        return false;
      };
    });
    const connection = await connect(standIn);
    const running = run(connection, STATEMENTS.slowQuery);
    running.catch(() => undefined);
    await arrived;
    await connection.close();
    expect(standIn.started.map(({ state }) => state)).toEqual(["CANCELLED"]);
    await failure(running);
    expect(await failure(connection.test())).toMatchObject({ code: "datasource-unavailable" });
  });
});

describe("the connection test", () => {
  it("looks for the host again where it was not found the first time", async () => {
    const standIn = await standInFor();
    const found = contextFor("athena");
    let asked = 0;
    const connection = await connect(
      standIn,
      {},
      {
        ...found,
        resolveHost: async (...host) => {
          asked += 1;
          if (asked === 1) throw new NoviError("datasource-unavailable", "Not found.");
          return found.resolveHost(...host);
        },
      },
    );
    expect((await failure(connection.test())).message).toBe("Not found.");
    await connection.test();
  });

  const testing = async (workgroup: StandInWorkgroup, extra: Record<string, unknown> = {}) => {
    const standIn = await standInFor({ workgroups: { primary: workgroup } });
    return { standIn, connection: await connect(standIn, extra) };
  };

  it("names the engine, and runs one query that reads no table", async () => {
    const { standIn, connection } = await testing({});
    expect(await connection.test()).toEqual({ version: "Amazon Athena (engine version 3)" });
    expect(standIn.started.map(({ text }) => text)).toEqual(["SELECT CAST(? AS varchar)"]);
    expect(standIn.problems).toEqual([]);
  });

  it.each<[string, StandInWorkgroup, RegExp]>([
    ["turned off", { state: "DISABLED" }, /turned off/],
    ["of an older engine", { engine: "Athena engine version 2" }, /version 2; Novi needs/],
    ["of another engine", { engine: "PySpark engine version 3" }, /runs an engine Novi does not/],
    ["that says nowhere to write", { output: null }, /nowhere to write its results/],
  ])("refuses a workgroup %s", async (_, workgroup, words) => {
    const { standIn, connection } = await testing(workgroup);
    const error = await failure(connection.test());
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(error.message).toMatch(words);
    expect(standIn.started).toEqual([]);
  });

  it("takes a workgroup whose results Athena keeps, or the form's own place for them", async () => {
    await (await testing({ output: null, managed: true })).connection.test();
    const { standIn, connection } = await testing(
      { output: null },
      { outputLocation: "s3://mine/novi/" },
    );
    await connection.test();
    expect(starts(standIn)[0]).toMatchObject({
      ResultConfiguration: { OutputLocation: "s3://mine/novi/" },
    });
  });
});

describe("the names a form offers", () => {
  const list = async (which: string, search: string, extra: Record<string, unknown> = {}) => {
    const standIn = await standInFor({
      listingPage: 1,
      workgroups: { primary: {}, analytics: {} },
      catalogs: { zoo: {}, "s3tablescatalog/lake": { b: [], a: [] } },
    });
    const offered = await athenaDriver().listChoices?.(
      athenaSettings(standIn.port, extra) as FormValue,
      contextFor("athena"),
      {
        list: which,
        search,
        limit: 2,
        signal: new AbortController().signal,
        heldSecret: () => undefined,
      },
    );
    expect(standIn.problems).toEqual([]);
    return offered;
  };

  it("are the account's workgroups and catalogs, before one is chosen", async () => {
    const none = { workgroup: "", catalog: "" };
    expect(await list("workgroups", "", none)).toEqual({
      choices: ["primary", "analytics"],
      more: 0,
    });
    // The catalog every account has comes first, whether or not it is listed.
    expect(await list("catalogs", "", none)).toEqual({
      choices: ["AwsDataCatalog", "zoo"],
      more: 1,
    });
    expect(await list("catalogs", "ZO", none)).toEqual({ choices: ["zoo"], more: 0 });
  });

  it("are the catalog's databases", async () => {
    expect(await list("databases", "", { catalog: "s3tablescatalog/lake" })).toEqual({
      choices: ["b", "a"],
      more: 0,
    });
  });

  it("are read no further than those shown, and only so far for a name nothing has", async () => {
    const offered = async (search: string) => {
      let pages = 0;
      // A listing that never ends.
      const standIn = await standInFor({}, (_, reply) => {
        pages += 1;
        const DatabaseList = Array.from({ length: 50 }, (__, at) => ({ Name: `d${pages}_${at}` }));
        json(reply, { DatabaseList, NextToken: `page ${pages}` });
        return true;
      });
      const settings = athenaSettings(standIn.port) as FormValue;
      const found = await athenaDriver().listChoices?.(settings, contextFor("athena"), {
        list: "databases",
        search,
        limit: 2,
        signal: new AbortController().signal,
        heldSecret: () => undefined,
      });
      return { found, pages };
    };
    expect(await offered("")).toEqual({
      found: { choices: ["d1_0", "d1_1"], more: null },
      pages: 1,
    });
    expect(await offered("D3_")).toMatchObject({ found: { more: null }, pages: 3 });
    expect(await offered("nothing")).toEqual({ found: { choices: [], more: null }, pages: 20 });
  });
});

describe("a listing", () => {
  const all = async (connection: Connection, options = {}) => {
    const pages: IntrospectedTable[][] = [];
    for await (const page of connection.introspect(options)) pages.push(page);
    return pages;
  };

  it("reads a database of many tables fifty at a time, with no query", async () => {
    const many = Array.from({ length: 1201 }, (_, index) => ({
      Name: `t${String(index).padStart(4, "0")}`,
      TableType: "EXTERNAL_TABLE",
      Columns: [{ Name: "a", Type: "int" }],
    }));
    const standIn = await standInFor({
      catalogs: { AwsDataCatalog: { small: many.slice(0, 1), big: many, none: [] } },
    });
    const connection = await connect(standIn);
    const pages = await all(connection);
    // Databases in order, whatever Athena's; an empty page is not handed over.
    expect(pages.map((page) => page.length)).toEqual([...Array(24).fill(50), 1, 1]);
    expect(pages.flat().map((table) => `${table.schema}.${table.name}`)).toEqual([
      ...many.map((table) => `big.${table.Name}`),
      "small.t0000",
    ]);
    expect((await all(connection, { schemas: ["small"] })).flat()).toHaveLength(1);
    expect(standIn.started).toEqual([]);
    expect(standIn.problems).toEqual([]);
  });

  it("asks Athena for the columns of Iceberg tables alone, a page of them in one query", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const tables = (await all(connection)).flat();
    expect(starts(standIn)).toHaveLength(1);
    expect(starts(standIn)[0]).toMatchObject({
      QueryString: expect.stringMatching(/FROM information_schema\.columns/),
      ExecutionParameters: ["'shop'", "'types_demo'"],
    });
    const demo = tables.find((table) => table.name === "types_demo");
    const names = demo?.columns.map((column) => column.name);
    expect(names).toContain("wide");
    expect(names).not.toContain("dropped_since");
    expect(standIn.problems).toEqual([]);
  });

  describe("of an Iceberg table whose own columns Athena does not give", () => {
    const iceberg = (Name: string) => ({
      Name,
      // As AWS Glue keeps them, which may be of another day.
      Columns: [{ Name: "dropped_since", Type: "bigint" }],
      Parameters: { table_type: "iceberg" },
    });
    const plain = (Name: string) => ({ Name, Columns: [{ Name: "a", Type: "int" }] });
    const connected = async (shop: StandInTable[], script: AthenaScript | null = null) => {
      // Another database comes after, in the order they are read.
      const catalogs = { AwsDataCatalog: { shop, zoo: [plain("cages")] } };
      const standIn = await standInFor({ catalogs }, script);
      return { standIn, connection: await connect(standIn) };
    };
    /** Each table listed: its columns, or why it was not read. */
    const said = (pages: IntrospectedTable[][]) =>
      Object.fromEntries(
        pages
          .flat()
          .map(({ schema, name, columns, unread }) => [
            `${schema}.${name}`,
            unread === undefined ? columns.map((column) => column.name) : { columns, unread },
          ]),
      );
    /** Fails every query that asks about the table `gone`, as Athena tells of it. */
    const failing =
      (status: Record<string, unknown>): AthenaScript =>
      (received, reply) => {
        const { path, body } = received;
        if (isStart(received) && body.includes("'gone'")) json(reply, { QueryExecutionId: "bad" });
        else if (path === "/query-executions/bad") {
          json(reply, execution({ State: "FAILED", ...status }, {}, "bad"));
        } else return false;
        return true;
      };

    it("says that one Athena leaves out was not read, gives none of Glue's columns, and goes on", async () => {
      const { connection, standIn } = await connected([
        iceberg("types_demo"),
        iceberg("gone"),
        plain("later"),
      ]);
      const tables = said(await all(connection));
      expect(tables).toEqual({
        "shop.types_demo": expect.arrayContaining(["id", "instant", "wide"]),
        "shop.gone": {
          columns: [],
          unread:
            "Athena gave no columns for this Iceberg table. Check that it can be queried in Athena.",
        },
        "shop.later": ["a"],
        "zoo.cages": ["a"],
      });
      expect(JSON.stringify(tables)).not.toContain("dropped_since");
      expect(starts(standIn)).toHaveLength(1);
    });

    it("finds the one that fails the query for a page of them, and says why in Athena's words", async () => {
      const { connection, standIn } = await connected(
        ["types_demo", "gone", "orders", "customers"].map(iceberg),
        failing({
          StateChangeReason: `ICEBERG_INVALID_METADATA: no metadata.json (${ATHENA_KEY.secretAccessKey})`,
        }),
      );
      expect(said(await all(connection))).toEqual({
        "shop.types_demo": expect.arrayContaining(["id", "instant", "wide"]),
        "shop.gone": {
          columns: [],
          unread: "ICEBERG_INVALID_METADATA: no metadata.json ([hidden])",
        },
        "shop.orders": expect.arrayContaining(["id", "region"]),
        "shop.customers": expect.arrayContaining(["id", "name"]),
        "zoo.cages": ["a"],
      });
      // All in one query, and then by halves, but for those already read.
      expect(starts(standIn).map(({ ExecutionParameters }) => ExecutionParameters)).toEqual([
        ["'shop'", "'types_demo'", "'gone'", "'orders'", "'customers'"],
        // Whether Athena reads any columns at all, before a table is held to be at fault.
        ["'information_schema'", "'columns'"],
        ["'shop'", "'types_demo'", "'gone'"],
        ["'shop'", "'types_demo'"],
        ["'shop'", "'gone'"],
        ["'shop'", "'orders'", "'customers'"],
      ]);
    });

    it("says so of a table whose files the access key may not read", async () => {
      const reason = "Access Denied (Service: Amazon S3; Status Code: 403)";
      const { connection } = await connected(
        [iceberg("gone")],
        failing({ StateChangeReason: reason, AthenaError: { ErrorType: 1501 } }),
      );
      expect(said(await all(connection))).toEqual({
        "shop.gone": { columns: [], unread: reason },
        "zoo.cages": ["a"],
      });
    });

    it.each([
      ["nowhere to write results", 401, "datasource-unavailable"],
      ["the account's time limit", 206, "query-timeout"],
    ])("ends for what no table is the cause of: %s", async (_, ErrorType, code) => {
      const { connection } = await connected(
        [iceberg("gone")],
        failing({ StateChangeReason: "No.", AthenaError: { ErrorType } }),
      );
      expect(await failure(all(connection))).toMatchObject({ code });
    });

    it("ends, and lists none of them, where Athena fails for every table", async () => {
      const StateChangeReason = "The data catalog does not answer.";
      const { connection, standIn } = await connected(
        [iceberg("types_demo")],
        (received, reply) => {
          if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
          else if (received.path === "/query-executions/q1") {
            json(reply, execution({ State: "FAILED", StateChangeReason }));
          } else return false;
          return true;
        },
      );
      expect(await failure(all(connection))).toMatchObject({
        code: "query-failed",
        details: { databaseMessage: StateChangeReason },
      });
      expect(starts(standIn)).toHaveLength(2);
    });

    it("ends at a row that has not as many values as there are columns", async () => {
      // As a table's second column without its type and all that follows it.
      const columns = [
        "table_name",
        "column_name",
        "data_type",
        "is_nullable",
        "comment",
        "extra_info",
      ];
      const names = columns.map((name): [string, string] => [name, "varchar"]);
      const { connection } = await connected([iceberg("types_demo")], (received, reply) => {
        if (isStart(received)) json(reply, { QueryExecutionId: "q1" });
        else if (isResult(received)) {
          const first = row("types_demo", "id", "bigint", "YES", null, null);
          json(reply, result([row(...columns), first, row("types_demo", "label")], names));
        } else if (received.path === "/query-executions/q1") {
          json(reply, execution({ State: "SUCCEEDED" }));
        } else return false;
        return true;
      });
      const error = await failure(all(connection));
      expect(error).toMatchObject({ code: "datasource-unavailable" });
      expect(error.message).toMatch(/not as many values as there are columns/);
    });

    it("ends where the access key may run no query, and leaves out no database for it", async () => {
      const { connection } = await connected([iceberg("gone")], (received, reply) => {
        if (!isStart(received)) return false;
        refuse(reply, "AccessDeniedException", "no");
        return true;
      });
      expect(await failure(all(connection))).toMatchObject({ code: "forbidden" });
    });
  });

  it("publishes no field of a table whose columns AWS Glue does not give in full, and goes on", async () => {
    const columns = [
      { Name: "a", Type: "int" },
      { Name: "b", Type: "string" },
    ];
    const shop = [
      { Name: "whole", Columns: columns },
      { Name: "typeless", Columns: [...columns, { Name: "c" }] },
      { Name: "nameless", Columns: [...columns, { Name: "", Type: "int" }] },
      // What a crawler makes of a file that holds the column it is partitioned by.
      { Name: "twice", Columns: columns, PartitionKeys: [{ Name: "b", Type: "string" }] },
      { Name: "empty", Columns: [] },
    ];
    const standIn = await standInFor({
      catalogs: { AwsDataCatalog: { shop, zoo: [{ Name: "cages", Columns: columns }] } },
    });
    const tables = (await all(await connect(standIn))).flat();
    expect(tables.map(({ name, columns, unread }) => [name, columns.length, unread])).toEqual([
      ["whole", 2, undefined],
      ["typeless", 0, "A column of this table was given without its name or its type."],
      ["nameless", 0, "A column of this table was given without its name or its type."],
      ["twice", 0, "Two columns of this table have the same name."],
      ["empty", 0, "The data catalog has no columns for this table."],
      ["cages", 2, undefined],
    ]);
    expect(tables[3]?.partitionKey).toEqual([]);
    expect(standIn.started).toEqual([]);
  });

  it("gives as a table's main time the first it is partitioned by, and none it only holds", async () => {
    const at = { Name: "at", Type: "timestamp" };
    const region = { Name: "region", Type: "string" };
    const day = { Name: "day", Type: "date" };
    const shop = [
      { Name: "held", Columns: [at] },
      { Name: "partitioned", Columns: [at], PartitionKeys: [region, day] },
      // A day kept as text is an administrator's to name.
      { Name: "text", Columns: [at], PartitionKeys: [{ Name: "day", Type: "string" }] },
    ];
    const standIn = await standInFor({ catalogs: { AwsDataCatalog: { shop } } });
    const tables = (await all(await connect(standIn))).flat();
    expect(tables.map(({ name, mainTime }) => [name, mainTime])).toEqual([
      ["held", null],
      ["partitioned", "day"],
      ["text", null],
    ]);
  });

  it("publishes no field of a table whose description is not of AWS's form, and goes on", async () => {
    const cost = { Name: "cost", Type: "double" };
    const day = { Name: "day", Type: "string" };
    const whole = { Columns: [cost], PartitionKeys: [day] };
    const iceberg = { table_type: "ICEBERG" };
    const described: Record<string, unknown>[] = [
      { ...whole, PartitionKeys: {} },
      { ...whole, PartitionKeys: { 0: day } },
      { ...whole, PartitionKeys: "day" },
      { ...whole, Columns: {} },
      { ...whole, Columns: 1 },
      { ...whole, Columns: {}, Parameters: iceberg },
      { ...whole, Parameters: [iceberg] },
    ];
    const shop = [
      ...described.map((each, at) => ({ Name: `t${at}`, ...each })),
      { Name: "u0", ...whole },
      // One left out says that there are none.
      { Name: "u1", Columns: [cost] },
      { Name: "u2", Columns: [cost], PartitionKeys: null, Parameters: null },
      { Name: "u3", PartitionKeys: [day] },
    ] as unknown as StandInTable[];
    const standIn = await standInFor({ catalogs: { AwsDataCatalog: { shop } } });
    const tables = (await all(await connect(standIn))).flat();
    const why = "The data catalog describes this table in a way Novi cannot read.";
    expect(tables.map(({ name, columns, unread }) => [name, columns.length, unread])).toEqual([
      ...described.map((_, at) => [`t${at}`, 0, why]),
      ["u0", 2, undefined],
      ["u1", 1, undefined],
      ["u2", 1, undefined],
      ["u3", 1, undefined],
    ]);
    expect(tables.flatMap((table) => table.partitionKey)).toEqual(["day", "day"]);
    expect(standIn.started).toEqual([]);
  });

  it("holds no more databases than its bound, and reads no page twice", async () => {
    let pages = 0;
    const names = Array.from({ length: 60_000 }, (_, at) => ({ Name: `d${at}` }));
    const standIn = await standInFor({}, ({ path }, reply) => {
      if (!path.includes("/databases?")) return false;
      pages += 1;
      json(reply, { DatabaseList: names, NextToken: `page ${pages}` });
      return true;
    });
    const connection = await connect(standIn);
    expect((await failure(all(connection))).message).toMatch(/more than 100,000 databases/);
    expect(pages).toBe(2);
    for (const answer of [
      { DatabaseList: [{ Name: "a" }], NextToken: "again" },
      { DatabaseList: [{ Name: "a" }], NextToken: 2 },
      { DatabaseList: [{}] },
      { NextToken: "more" },
      {},
    ]) {
      standIn.script = ({ path }, reply) => {
        if (!path.includes("/databases?")) return false;
        json(reply, answer);
        return true;
      };
      const error = await failure(all(connection));
      expect(error, JSON.stringify(answer)).toMatchObject({ code: "datasource-unavailable" });
      expect(error.message).toMatch(/could not read what was answered/);
    }
  });

  it("leaves out a database the key may not read, unless it is asked for or is all there is", async () => {
    const standIn = await standInFor({}, ({ path }, reply) => {
      if (!path.includes("/databases/shop/tables")) return false;
      refuse(reply, "MetadataException", "User … is not authorized to perform: glue:GetTables");
      return true;
    });
    const connection = await connect(standIn);
    const names = (await all(connection)).flat().map((table) => table.name);
    expect(names).toEqual(["old_orders"]);
    const chosen = await failure(all(connection, { schemas: ["shop"] }));
    expect(chosen).toMatchObject({ code: "forbidden" });
    expect(chosen.message).toMatch(/data catalog "AwsDataCatalog".*AWS Glue or Lake Formation/);
    standIn.script = ({ path }, reply) => {
      if (!path.includes("/tables")) return false;
      refuse(reply, "AccessDeniedException", "no");
      return true;
    };
    expect((await failure(all(connection))).message).toMatch(/athena:ListTableMetadata/);
  });

  it.each([
    ["The metastore had an error", "datasource-unavailable", /could not read the data catalog/],
    ["User … is not authorized", "forbidden", /may not read the data catalog/],
  ])("ends where a database is half listed (%s)", async (message, code, words) => {
    const standIn = await standInFor({ listingPage: 2 }, ({ path }, reply) => {
      if (!path.includes("/tables") || !path.includes("NextToken=")) return false;
      refuse(reply, "MetadataException", message);
      return true;
    });
    const error = await failure(all(await connect(standIn)));
    expect(error).toMatchObject({ code });
    expect(error.message).toMatch(words);
  });

  it("stops where it is told to", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const controller = new AbortController();
    const work = (async () => {
      for await (const _ of connection.introspect({ signal: controller.signal })) {
        controller.abort();
      }
    })();
    expect(await failure(work)).toMatchObject({ code: "query-cancelled" });
  });
});
