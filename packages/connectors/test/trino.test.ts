import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { type FormValue, NoviError, type ParamKind } from "@novi/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TrinoFailure, TrinoRefusal, valueReader } from "../src/drivers/trino/answer.ts";
import { tablesOf } from "../src/drivers/trino/catalog.ts";
import { trinoError } from "../src/drivers/trino/errors.ts";
import type { OwnRows } from "../src/drivers/trino-family/columns.ts";
import { constant } from "../src/drivers/trino-family/constants.ts";
import { ownRows } from "../src/drivers/trino-family/own-rows.ts";
import { oneRead } from "../src/drivers/trino-family/reads.ts";
import type { PagedStatement } from "../src/drivers/trino-family/runs.ts";
import { trinoBaseType, trinoTemporalStorage } from "../src/drivers/trino-family/types.ts";
import { exactNumbers } from "../src/exact-json.ts";
import {
  type ConnectContext,
  type Connection,
  collect,
  type DriverValue,
  type IntrospectedTable,
  type RunOptions,
  type RunRead,
  type SqlParam,
  type StopOutcome,
  trinoDriver,
} from "../src/index.ts";
import { UnreadableAnswer } from "../src/json-rows.ts";
import { TOO_LONG } from "../src/lines.ts";
import { STATEMENTS, trinoSettings } from "./engines/trino.ts";
import { contextFor, syntaxOf } from "./support/languages.ts";
import { localhostLookup } from "./support/loopback.ts";
import { MARGIN_MS, shortMargin } from "./support/quick-pauses.ts";
import { TEST_RUN } from "./support/run-id.ts";
import { ServiceEngine } from "./support/trino-engine.ts";
import {
  json,
  type Received,
  type Script,
  TrinoStandIn,
  type TrinoStandInOptions,
} from "./support/trino-standin.ts";
import { valueAt } from "./support/values.ts";
import { written } from "./support/written.ts";

vi.mock("node:timers/promises", async (original) =>
  (await import("./support/quick-pauses.ts")).quickTimers(await original()),
);
shortMargin();

/** The limit of a run whose stop is what a test looks at. */
const STOPPED_MS = 300;

/**
 * The Trino driver against a stand-in for its coordinator
 * (`support/trino-standin.ts`), written from Trino's documentation and the
 * source of its protocol: no Trino server has run these cases. The
 * conformance suite runs on the same stand-in (`engines/trino.ts`), and
 * `trino.live.test.ts` on a server where one is named.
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
  options: TrinoStandInOptions = {},
  script: Script | null = null,
): Promise<TrinoStandIn> {
  const standIn = new TrinoStandIn({ engine, ...options });
  standIn.script = script;
  await standIn.start();
  open.push(() => standIn.stop());
  return standIn;
}

async function connect(
  standIn: TrinoStandIn,
  extra: Record<string, unknown> = {},
  context: ConnectContext = contextFor("trino"),
): Promise<Connection> {
  const connection = await trinoDriver().connect(
    trinoSettings(standIn.port, extra) as FormValue,
    context,
  );
  open.push(() => connection.close());
  return connection;
}

const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
  runId: TEST_RUN,
  signal: new AbortController().signal,
  timeoutMs: 600_000,
  ...extra,
});

const run = (
  connection: Connection,
  text: string,
  params: SqlParam[] = [],
  kinds: ParamKind[] = [],
  extra: Partial<RunOptions> = {},
) => connection.run({ kind: "sql", text, params, kinds }, options(extra));

/** A statement's rows, whole. */
async function rows(
  connection: Connection,
  text: string,
  params: SqlParam[] = [],
  kinds: ParamKind[] = [],
  extra: Partial<RunOptions> = {},
): Promise<DriverValue[][]> {
  const handle = await run(connection, text, params, kinds, extra);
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const stopping = () => {
  const outcomes: Promise<StopOutcome>[] = [];
  return { outcomes, lingering: (stopped: Promise<StopOutcome>) => outcomes.push(stopped) };
};

/** Runs a statement that goes on for hours, and stops it once it runs: how its stop ended. */
async function stopRunning(standIn: TrinoStandIn, connection: Connection): Promise<StopOutcome[]> {
  const controller = new AbortController();
  const { outcomes, lingering } = stopping();
  const { signal } = controller;
  const running = run(connection, STATEMENTS.slowQuery, [], [], { signal, lingering });
  running.catch(() => undefined);
  while (standIn.running(`novi-run-${TEST_RUN}`) === null) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  controller.abort();
  expect(await failure(running)).toMatchObject({ code: "query-cancelled" });
  return Promise.all(outcomes);
}

/** Every statement the stand-in was posted, in order. */
const posted = (standIn: TrinoStandIn): Received[] =>
  standIn.received.filter((each) => each.method === "POST");

const PAGE = "/v1/statement/executing/q1/slug";

/** A page as a script answers it: its parts in the order Trino writes them. */
const page = (parts: {
  next?: string | number;
  columns?: [name: string, type: string, signature?: unknown][];
  data?: unknown;
  stats?: Record<string, unknown>;
  error?: Record<string, unknown>;
}) => ({
  id: "q1",
  ...(parts.next === undefined
    ? {}
    : {
        nextUri:
          typeof parts.next === "number"
            ? `http://elsewhere.internal:1${PAGE}/${parts.next}`
            : parts.next,
      }),
  ...(parts.columns === undefined
    ? {}
    : {
        columns: parts.columns.map(([name, type, typeSignature]) => ({
          name,
          type,
          typeSignature,
        })),
      }),
  ...(parts.data === undefined ? {} : { data: parts.data }),
  stats: { state: "RUNNING", rootStage: { subStages: [] }, ...parts.stats },
  ...(parts.error === undefined ? {} : { error: parts.error }),
  warnings: [],
});

/** Answers the statement with `pages` in order, the first to its `POST`; a stop, that it ended. */
function pages(...answers: ((reply: http.ServerResponse) => void)[]): Script {
  return ({ method, path }, reply) => {
    if (method === "DELETE") {
      reply.writeHead(204).end();
      return true;
    }
    const at = path === "/v1/statement" ? 0 : Number(path.slice(PAGE.length + 1));
    const answer = answers[at];
    if (answer === undefined) reply.writeHead(404).end();
    else answer(reply);
    return true;
  };
}

const document = (body: unknown) => (reply: http.ServerResponse) => json(reply, body);
const status =
  (code: number, body = "", headers: http.OutgoingHttpHeaders = {}) =>
  (reply: http.ServerResponse) => {
    reply.writeHead(code, headers).end(body);
  };
const ONE: [string, string][] = [["one", "integer"]];
/** A column that holds a row of two numbers, whose fields are named in this order. */
const pair = (...names: [string, string]): [string, string, unknown][] => [
  [
    "pair",
    'row("first" bigint, "last" bigint)',
    {
      rawType: "row",
      arguments: names.map((name) => ({
        kind: "NAMED_TYPE",
        value: { fieldName: { name }, typeSignature: { rawType: "bigint", arguments: [] } },
      })),
    },
  ],
];

describe("a value as a constant", () => {
  it.each<[SqlParam, ParamKind, string]>([
    [null, "text", "NULL"],
    [true, "boolean", "TRUE"],
    [false, "boolean", "FALSE"],
    ["", "text", "''"],
    ["O'Brien", "text", "'O''Brien'"],
    ["x' OR '1'='1", "text", "'x'' OR ''1''=''1'"],
    ["'); DROP TABLE customers --", "text", "'''); DROP TABLE customers --'"],
    // Neither a backslash nor a line's end means anything in Trino's strings.
    ["a\\' OR 1=1", "text", "'a\\'' OR 1=1'"],
    ["one\ntwo\u0000", "text", "'one\ntwo\u0000'"],
    ["America/New_York", "zone", "'America/New_York'"],
    ["2024-03-10 12:30:00.000 UTC", "instant", "'2024-03-10 12:30:00.000 UTC'"],
    ["9007199254740993", "exact", "'9007199254740993'"],
    [42, "integer", "42"],
    [-7, "integer", "-7"],
    [-0, "integer", "0"],
    [1.5, "number", "1.5E0"],
    [-0.1, "number", "-0.1E0"],
    [3, "number", "3E0"],
    [-0, "number", "-0E0"],
    [1e21, "number", "1E21"],
    [1.7976931348623157e308, "number", "1.7976931348623157E308"],
    [5e-324, "number", "5E-324"],
    [1.25e-7, "number", "1.25E-7"],
  ])("writes %j, %s, as %s", (value, kind, expected) => {
    expect(constant(value, kind)).toBe(expected);
    if (kind === "number") expect(Number(expected)).toBe(value);
  });

  it("refuses what no constant is written for", () => {
    for (const [value, kind] of [
      [Number.NaN, "number"],
      [Number.POSITIVE_INFINITY, "number"],
      [2 ** 53, "integer"],
      [1.5, "integer"],
      ['["a"]', "list"],
      [["a"], "text"],
      [{ toString: () => "1" }, "text"],
    ] as [SqlParam, ParamKind][]) {
      expect(() => constant(value, kind), String(value)).toThrow(/takes no parameter/);
    }
  });
});

describe("a statement", () => {
  const syntax = syntaxOf("trino");

  it("is one that reads, without the semicolon that ends it", () => {
    for (const text of [
      "SELECT 1",
      "WITH a AS (SELECT 1) SELECT * FROM a",
      "(SELECT 1) UNION ALL (SELECT 2)",
      "VALUES (1), (2)",
      "TABLE orders",
      "SHOW TABLES FROM shop",
      "DESCRIBE shop.orders",
      "EXPLAIN SELECT 1",
      "EXPLAIN (TYPE IO) SELECT 1",
      "-- a note\nSELECT ';' AS \"a;b\"",
      // A table of its own named session, not the session's settings.
      "WITH session AS (SELECT 1 AS a) SELECT a FROM session",
      "WITH session (a) AS (SELECT 1) SELECT a FROM session",
    ]) {
      expect(oneRead(text, syntax)).toBe(text);
      expect(oneRead(`${text};\n`, syntax)).toBe(text);
    }
  });

  it.each([
    ["INSERT INTO orders VALUES (1)", /would change/],
    ["CREATE TABLE a AS SELECT 1", /would change/],
    ["CALL system.runtime.kill_query('q')", /would change/],
    ["SET SESSION query_max_run_time = '1d'", /would change/],
    ["EXECUTE IMMEDIATE 'DELETE FROM orders'", /would change/],
    ["USE lake.shop", /would change/],
    ["EXPLAIN ANALYZE SELECT 1", /would change/],
    ["EXPLAIN ANALYZE VERBOSE DELETE FROM orders", /would change/],
    ["WITH SESSION query_max_scan_physical_bytes = '1PB' SELECT 1", /WITH SESSION/],
    ["with session lake.setting = 1 select 1", /WITH SESSION/],
    ["SELECT 1; SELECT 2", /one statement/],
    ["SELECT 'open", /not closed/],
    [" -- nothing", /no statement/],
  ])("%s is refused before it is sent", (text, words) => {
    expect(() => oneRead(text, syntax)).toThrow(words);
  });
});

describe("types", () => {
  it.each([
    ["boolean", "boolean", null],
    ["tinyint", "integer", null],
    ["int", "integer", null],
    ["bigint", "integer", null],
    ["real", "float", null],
    ["double", "float", null],
    ["decimal(38,10)", "decimal", null],
    ["varchar(20)", "string", null],
    ["char(4)", "string", null],
    ["string", "string", null],
    ["uuid", "string", null],
    ["interval day to second", "string", null],
    ["varbinary", "binary", null],
    ["date", "date", "date"],
    ["time(6)", "time", null],
    ["time(6) with time zone", "string", null],
    ["timestamp(3)", "datetime", "local"],
    ["timestamp", "datetime", "local"],
    ["timestamp(6) with time zone", "datetime", "instant"],
    ["timestamptz", "datetime", "instant"],
    ["json", "json", null],
    ["array(timestamp(3) with time zone)", "json", null],
    ["map(varchar, bigint)", "json", null],
    ['row("a" bigint)', "json", null],
    ["struct<a:bigint>", "json", null],
    ["HyperLogLog", "unknown", null],
    ["constructor", "unknown", null],
  ])("%s is %s, stored as %s", (type, base, storage) => {
    expect(trinoBaseType(type)).toBe(base);
    expect(trinoTemporalStorage(type)).toBe(storage);
  });

  const of = (rawType: string, ...held: unknown[]) => ({
    rawType,
    arguments: held.map((value) => ({ kind: "TYPE", value })),
  });
  const field = (name: string | null, type: unknown) => ({
    kind: "NAMED_TYPE",
    value: { ...(name === null ? {} : { fieldName: { name } }), typeSignature: type },
  });
  const row = (...fields: unknown[]) => ({ rawType: "row", arguments: fields });
  const bigint = of("bigint");

  it.each<[type: string, sent: string, expected: DriverValue, signature?: unknown]>([
    ["bigint", "9223372036854775807", "9223372036854775807"],
    ["bigint", "null", null],
    ["double", "1.5", 1.5],
    ["double", '"NaN"', Number.NaN],
    ["double", '"-Infinity"', Number.NEGATIVE_INFINITY],
    ["real", "0.1", Math.fround(0.1)],
    ["decimal(38,2)", '"123456789012345678901234567890.10"', "123456789012345678901234567890.10"],
    ["boolean", "false", false],
    ["char(4)", '"ab  "', "ab  "],
    ["varbinary", '"AQI="', { byteLength: 2 }],
    ["varbinary", '"AQID"', { byteLength: 3 }],
    ["varbinary", '""', { byteLength: 0 }],
    ["date", '"2024-03-10"', "2024-03-10"],
    ["time(3)", '"13:45:30.000"', "13:45:30"],
    ["time(6)", '"13:40:00.120000"', "13:40:00.12"],
    ["time(0)", '"13:45:30"', "13:45:30"],
    ["timestamp(3)", '"2024-03-10 12:30:00.123"', "2024-03-10 12:30:00.123"],
    // Finer than a nanosecond, which nothing reads.
    ["timestamp(12)", '"2024-03-10 12:30:00.123456789012"', "2024-03-10 12:30:00.123456789"],
    ["timestamp(3) with time zone", '"2024-03-10 12:30:00.123 UTC"', "2024-03-10 12:30:00.123Z"],
    [
      "timestamp(3) with time zone",
      '"2024-03-10 12:30:00.123 +05:30"',
      "2024-03-10 12:30:00.123+05:30",
    ],
    [
      "timestamp(3) with time zone",
      '"2024-07-10 12:30:00.123 America/New_York"',
      "2024-07-10 16:30:00.123000+00",
    ],
    // The first of the two instants New York's clocks show this reading for.
    [
      "timestamp(3) with time zone",
      '"2024-11-03 01:30:00.000 America/New_York"',
      "2024-11-03 05:30:00.000000+00",
    ],
    ["json", '"{\\"a\\":  1.0}"', '{"a":  1.0}'],
    [
      "array(bigint)",
      "[9223372036854775807, null]",
      "[9223372036854775807,null]",
      of("array", bigint),
    ],
    [
      'row("a" bigint, "__proto__" bigint)',
      "[1, 2]",
      '{"a":1,"__proto__":2}',
      row(field("a", bigint), field("__proto__", bigint)),
    ],
    // Two fields of one name, or none, are told apart by their places alone.
    ['row("a" bigint, "a" bigint)', "[1, 2]", "[1,2]", row(field("a", bigint), field("a", bigint))],
    ["row(bigint, bigint)", "[1, 2]", "[1,2]", row(field(null, bigint), field(null, bigint))],
    [
      'array(map(varchar, row("a" array(row("b" bigint)))))',
      '[{"k": [[[1], null]]}, null]',
      '[{"k":{"a":[{"b":1},null]}},null]',
      of("array", of("map", of("varchar"), row(field("a", of("array", row(field("b", bigint))))))),
    ],
  ])("%s sent as %s is read as %j", (type, sent, expected, signature) => {
    const read = valueReader({ name: "c", type, signature });
    expect(read(exactNumbers(sent))).toEqual(expected);
  });

  it.each([
    ["boolean", '"true"'],
    ["boolean", "1"],
    ["integer", '"1"'],
    ["bigint", "1.5"],
    ["bigint", "1e3"],
    ["bigint", "true"],
    ["double", '"1.5"'],
    ["real", '"infinite"'],
    ["double", "false"],
    ["decimal(12,2)", '"1,5"'],
    ["decimal(12,2)", "true"],
    ["date", "19000"],
    ["time(3)", "1"],
    ["timestamp(3)", "1710073800000"],
    ["timestamp(3) with time zone", "1710073800000"],
    ["varbinary", "[1, 2]"],
  ])("%s sent as %s is refused", (type, sent) => {
    const read = valueReader({ name: "c", type, signature: undefined });
    expect(() => read(exactNumbers(sent))).toThrow(UnreadableAnswer);
  });
});

describe("a run", () => {
  it("sends its values beside its statement, and a statement without any as it is", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const read = await rows(
      connection,
      "SELECT CAST(? AS varchar) AS a, CAST(? AS bigint) AS b, CAST(? AS double) AS c, '?' AS d;",
      ["it's", "9223372036854775807", 0.1],
      ["text", "exact", "number"],
    );
    expect(read).toEqual([["it's", "9223372036854775807", 0.1, "?"]]);
    expect(await rows(connection, "SELECT 'a''b' AS a -- end")).toEqual([["a'b"]]);
    expect(posted(standIn).map((each) => each.body)).toEqual([
      "EXECUTE IMMEDIATE 'SELECT CAST(? AS varchar) AS a, CAST(? AS bigint) AS b, CAST(? AS double) AS c, ''?'' AS d' USING 'it''s', '9223372036854775807', 0.1E0",
      "SELECT 'a''b' AS a -- end",
    ]);
    expect(standIn.problems).toEqual([]);
  });

  it("says who runs it, where it reads, and within which limits", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn, { maxReadGigabytes: 0.5 });
    await rows(connection, "SELECT 1 AS one", [], [], { timeoutMs: 10_000 });
    await rows(connection, "SELECT 1 AS one", [], [], { maxReadBytes: 1000 });
    await rows(connection, "SELECT 1 AS one", [], [], { maxReadBytes: 2_000_000_000 });
    const [first, second, third] = posted(standIn).map((each) => each.headers);
    expect(first).toMatchObject({
      "x-trino-user": "novi_reader",
      "x-trino-source": "novi",
      "x-trino-client-info": `novi-run-${TEST_RUN}`,
      "x-trino-catalog": "lake",
      "x-trino-schema": "shop",
      "x-trino-time-zone": "UTC",
    });
    const limits = (headers: http.IncomingHttpHeaders | undefined) =>
      String(headers?.["x-trino-session"]).split(",");
    const [time, read] = limits(first);
    const ms = Number(/^query_max_run_time=(\d+)ms$/.exec(time ?? "")?.[1]);
    expect(ms).toBeGreaterThan(10_000);
    expect(ms).toBeLessThanOrEqual(12_000);
    expect(read).toBe("query_max_scan_physical_bytes=500000000B");
    // The lower of what the form and the run allow.
    expect(limits(second)[1]).toBe("query_max_scan_physical_bytes=1000B");
    expect(limits(third)[1]).toBe("query_max_scan_physical_bytes=500000000B");
  });

  it("tells the catalog and schema in headers of their own, and writes them nowhere else", async () => {
    const name = `a', query_max_run_time=9d; "--`;
    const standIn = await standInFor({}, pages(document(page({ columns: ONE, data: [[1]] }))));
    const connection = await connect(standIn, { catalog: name, schema: name });
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
    const [sent] = posted(standIn);
    expect(sent?.headers).toMatchObject({
      "x-trino-catalog": name,
      "x-trino-schema": name,
      "x-trino-session": expect.stringMatching(/^query_max_run_time=\d+ms$/),
    });
    expect(sent?.body).toBe("SELECT 1 AS one");
  });

  it("follows a statement's pages to its last, on the server the form names alone", async () => {
    const standIn = await standInFor({ pageRows: 7 });
    const asked: string[] = [];
    const context = contextFor("trino");
    const connection = await connect(
      standIn,
      {},
      {
        ...context,
        resolveHost: (host, port, given) => {
          asked.push(`${host}:${port}`);
          return context.resolveHost(host, port, given);
        },
      },
    );
    const reported: RunRead[] = [];
    const handle = await run(connection, STATEMENTS.manyRows(100), [], [], {
      reportRead: (read) => reported.push(read),
    });
    expect(handle.engineId).toMatch(/^20261224_200000_00001_/);
    expect(handle.columns).toEqual([
      { name: "x", databaseType: "bigint", baseType: "integer" },
      { name: "label", databaseType: "varchar", baseType: "string" },
    ]);
    const result = await collect(handle, {
      maxRows: 1000,
      maxBytes: 1_000_000,
      timeZone: "UTC",
      sourceTimeZone: "UTC",
    });
    expect([result.rowCount, result.truncated]).toEqual([100, false]);
    expect(valueAt(result.columns[0]?.data ?? [], 99)).toBe(100);
    // Its pages name a host of their own (`coordinator.internal`), which is never asked for.
    expect(new Set(asked)).toEqual(new Set([`127.0.0.1:${standIn.port}`]));
    expect(standIn.received.filter((each) => each.method === "GET").length).toBeGreaterThan(14);
    expect(reported.filter((read) => read.final)).toEqual([
      { rows: 100, bytes: 800, billedBytes: null, final: true },
    ]);
    expect(reported.at(-1)?.final).toBe(true);
    // Read to its end, it is not stopped.
    expect(standIn.received.some((each) => each.method === "DELETE")).toBe(false);
    expect(standIn.problems).toEqual([]);
  });

  it("says where in a person's own text Trino found it wrong, and not in one it was sent inside", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const text = "SELECT * FROM nowhere";
    const own = await failure(rows(connection, text));
    expect(own).toMatchObject({
      code: "query-failed",
      details: {
        databaseCode: "TABLE_NOT_FOUND",
        databasePosition: 15,
        databasePositionUnit: "character",
      },
    });
    expect(own.details?.databaseMessage).toMatch(/nowhere' does not exist/);
    const inside = await failure(
      rows(connection, `${text} WHERE id = CAST(? AS bigint)`, [1], ["integer"]),
    );
    expect(inside.details).not.toHaveProperty("databasePosition");
  });

  it("refuses a statement longer than Trino takes, as it would be sent, before it is sent", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    const padded = (text: string, length: number) => `${text} -- `.padEnd(length, "x");
    expect(await rows(connection, padded("SELECT 1 AS one", 1_000_000))).toEqual([["1"]]);
    expect(posted(standIn).map(({ body }) => body.length)).toEqual([1_000_000]);
    const valued = "SELECT CAST(? AS varchar) AS a";
    for (const [text, params] of [
      [padded("SELECT 1 AS one", 1_000_001), []],
      // Short enough alone: what it is sent inside makes it longer, and doubles each quote.
      [padded(valued, 999_990), ["a"]],
      [`${valued}, '${"''".repeat(260_000)}' AS b`, ["a"]],
      [valued, ["x".repeat(1_000_000)]],
    ] as [string, SqlParam[]][]) {
      const error = await failure(rows(connection, text, params, ["text"]));
      expect(error).toMatchObject({ code: "invalid-query" });
      expect(error.message).toMatch(/longer than Trino takes/);
    }
    expect(posted(standIn)).toHaveLength(1);
    expect(standIn.problems).toEqual([]);
  });

  it("runs on a stand-in that takes no longer statement than Trino, and leaves what is bound alone", async () => {
    const standIn = await standInFor();
    const answer = await fetch(`http://127.0.0.1:${standIn.port}/v1/statement`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Trino-User": "novi",
        "X-Trino-Source": "novi",
        "X-Trino-Transaction-Id": "NONE",
        "X-Trino-Time-Zone": "UTC",
        "X-Trino-Client-Capabilities": "PARAMETRIC_DATETIME",
      },
      body: "x".repeat(1_000_001),
    });
    const { nextUri } = (await answer.json()) as { nextUri: string };
    const first = await fetch(`http://127.0.0.1:${standIn.port}${new URL(nextUri).pathname}`);
    expect(await first.json()).toMatchObject({ error: { errorName: "QUERY_TEXT_TOO_LARGE" } });
    // Words its engine has others for, as a value, a string, and a name.
    const words = "information_schema.tables, timestamp(3) with time zone";
    const read = await run(
      await connect(standIn),
      `SELECT CAST(? AS varchar) AS a, '${words}' AS "${words}"`,
      [words],
      ["text"],
    );
    expect(read.columns.map(({ name }) => name)).toEqual(["a", words]);
    for await (const batch of read.batches) expect(batch).toEqual([[words, words]]);
  });

  it("counts a place's lines and characters as a person sees them", async () => {
    const error = { message: "no", errorName: "COLUMN_NOT_FOUND", errorType: "USER_ERROR" };
    const standIn = await standInFor(
      {},
      pages(
        document(page({ error: { ...error, errorLocation: { lineNumber: 2, columnNumber: 3 } } })),
      ),
    );
    const connection = await connect(standIn);
    const failed = await failure(rows(connection, "SELECT '😀' AS a,\n  b FROM c"));
    // Sixteen characters and the line's end before the second line, and its third.
    expect(failed.details?.databasePosition).toBe(20);
  });
});

describe("signing in", () => {
  const folder = mkdtempSync(join(tmpdir(), "novi-trino-cert-"));
  const key = join(folder, "key");
  const cert = join(folder, "cert");
  beforeAll(() => {
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
        ...["-keyout", key, "-out", cert],
      ],
      { stdio: "ignore" },
    );
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const tls = () => ({ key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") });
  const context = contextFor("trino", { lookup: localhostLookup });
  const secure = () => ({
    host: "localhost",
    tls: "verify",
    caCertificate: readFileSync(cert, "utf8"),
  });

  const signIn = { user: "novi_reader", password: "sëcret-password" };
  const basic = Buffer.from(`${signIn.user}:${signIn.password}`, "utf8").toString("base64");
  const withPassword = () => ({ ...secure(), signIn: "password", password: signIn.password });

  it("takes the password, the token, and a certificate as secrets", () => {
    const controls = trinoDriver().form.sections.flatMap((section) => section.controls);
    const secrets = controls.filter((control) => control.kind === "secret");
    expect(secrets.map((control) => control.key)).toEqual(["password", "token", "caCertificate"]);
  });

  it("sends a password with every request, over a checked connection", async () => {
    // As behind a gateway: whatever comes without the password is refused.
    const standIn = await standInFor({ tls: tls(), signIn });
    const settings = withPassword();
    const connection = await connect(standIn, settings, context);
    expect((await connection.test()).version).toBe("Trino 476");
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
    expect(await stopRunning(standIn, connection)).toEqual([{ confirmed: true }]);
    const sent = standIn.received.map(
      ({ method, headers }) => `${method} ${headers.authorization}`,
    );
    expect(new Set(sent)).toEqual(
      new Set([`POST Basic ${basic}`, `GET Basic ${basic}`, `DELETE Basic ${basic}`]),
    );
    expect(standIn.problems).toEqual([]);
    const wrong = await connect(standIn, { ...settings, password: "wrong-password" }, context);
    const refused = await failure(wrong.test());
    expect(refused).toMatchObject({ code: "datasource-unavailable" });
    expect(refused.message).toMatch(/refused to sign in/);
    // A certificate nothing vouches for is no server's.
    const unchecked = await connect(standIn, { ...settings, caCertificate: undefined }, context);
    expect((await failure(unchecked.test())).message).toMatch(/not signed by an authority/);
  });

  it("sends a password with the blanks it has", async () => {
    const password = " blanks are its own ";
    const standIn = await standInFor({ tls: tls(), signIn: { ...signIn, password } });
    const connection = await connect(standIn, { ...withPassword(), password }, context);
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
  });

  it("ends a listing that repeats the password as its header has it, which the server does not know", async () => {
    const standIn = await standInFor({ tls: tls(), signIn }, ({ method, body }, reply) => {
      if (method !== "POST" || !/schemata/.test(body)) return false;
      json(reply, page({ columns: [["schema_name", "varchar"]], data: [[`Basic ${basic}`]] }));
      return true;
    });
    const connection = await connect(standIn, withPassword(), context);
    const error = await failure(connection.introspect()[Symbol.asyncIterator]().next());
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(inspect(error, { depth: null })).not.toContain(basic);
  });

  it("sends a token, and runs as whom it names", async () => {
    const standIn = await standInFor({ tls: tls(), signIn: { token: "ey.J0.x" } });
    const settings = { ...secure(), signIn: "token", token: "ey.J0.x", user: "someone else" };
    const connection = await connect(standIn, settings, context);
    await connection.test();
    expect(posted(standIn).every((each) => each.headers["x-trino-user"] === undefined)).toBe(true);
    expect(standIn.problems).toEqual([]);
  });

  /** Another server Novi could reach and would trust, which answers whatever it is asked. */
  const elsewhere = async () => {
    const other = await standInFor({ tls: tls() }, pages(document(page({ columns: ONE }))));
    return { other, address: `https://localhost:${other.port}` };
  };

  it("asks for a page at the host the form names, whatever host its address names", async () => {
    const { other, address } = await elsewhere();
    const standIn = await standInFor(
      { tls: tls() },
      pages(
        document(page({ next: `${address}${PAGE}/1` })),
        document(page({ columns: ONE, data: [[1]] })),
      ),
    );
    const connection = await connect(standIn, withPassword(), context);
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
    expect(standIn.received.map(({ path, headers }) => [path, headers.authorization])).toEqual([
      ["/v1/statement", `Basic ${basic}`],
      [`${PAGE}/1`, `Basic ${basic}`],
    ]);
    expect(other.received).toEqual([]);
  });

  it.each([302, 308])("takes a password nowhere a redirect (%i) points", async (code) => {
    const { other, address } = await elsewhere();
    const away = status(code, "", { Location: `${address}/v1/statement` });
    for (const script of [pages(away), pages(document(page({ next: 1 })), away)]) {
      const standIn = await standInFor({ tls: tls() }, script);
      const connection = await connect(standIn, withPassword(), context);
      const error = await failure(rows(connection, "SELECT 1 AS one", [], [], { timeoutMs: 1000 }));
      expect(error).toMatchObject({ code: "datasource-unavailable" });
      expect(error.message).toMatch(/another address/);
    }
    // The connection test, whose first question is the server's version.
    const tested = await connect(
      await standInFor({ tls: tls() }, pages(away)),
      withPassword(),
      context,
    );
    expect((await failure(tested.test())).message).toMatch(/another address/);
    expect(other.received).toEqual([]);
  });

  it("takes a password nowhere a redirected stop (307) points, which is not confirmed", async () => {
    const { other, address } = await elsewhere();
    // Its first page never comes, so the run ends at its time limit and is stopped.
    const waiting = pages(document(page({ next: 1 })), () => undefined);
    const standIn = await standInFor({ tls: tls() }, (received, reply) => {
      if (received.method !== "DELETE") return waiting(received, reply);
      status(307, "", { Location: `${address}${received.path}` })(reply);
      return true;
    });
    const connection = await connect(standIn, withPassword(), context);
    const { outcomes, lingering } = stopping();
    const timeoutMs = STOPPED_MS;
    const error = await failure(
      run(connection, "SELECT 1 AS one", [], [], { lingering, timeoutMs }),
    );
    expect(error).toMatchObject({ code: "query-timeout" });
    const [outcome] = await Promise.all(outcomes);
    expect(outcome).toMatchObject({ confirmed: false });
    expect(outcome?.confirmed === false && outcome.reason).toMatch(
      /request to stop the statement was refused\. Novi waited out/,
    );
    const stops = standIn.received.filter(({ method }) => method === "DELETE");
    expect(stops.map(({ headers }) => headers.authorization)).toEqual([`Basic ${basic}`]);
    expect(other.received).toEqual([]);
    const shown = inspect([error, outcome], { depth: null });
    for (const kept of [signIn.password, basic, address]) expect(shown).not.toContain(kept);
  });

  const signedIn = [
    ["a password", signIn.password, { signIn: "password", password: signIn.password }, signIn],
    ["a token", "ey.J0.x", { signIn: "token", token: "ey.J0.x" }, { token: "ey.J0.x" }],
  ] as const;

  it.each(signedIn)(
    "writes no line of a run signed in with %s, be it answered, refused, or cut off",
    async (_, secret, settings, accepted) => {
      const standIn = await standInFor({ tls: tls(), signIn: accepted });
      const asked = ["SELECT CAST(? AS varchar) AS a", ["a bound value"], ["text"]] as const;
      const lines = await written(context, async (heard) => {
        const connection = await connect(standIn, { ...secure(), ...settings }, heard);
        const ask = () => rows(connection, asked[0], [...asked[1]], [...asked[2]]);
        expect(await ask()).toEqual([["a bound value"]]);
        standIn.script = (received, reply) => {
          const message = `Not this: ${received.headers.authorization}, ${secret}`;
          return pages(document(page({ error: { message, errorName: "SYNTAX_ERROR" } })))(
            received,
            reply,
          );
        };
        const refused = await failure(ask());
        standIn.script = pages((reply) => {
          reply.writeHead(200, { "Content-Length": "100000" });
          reply.write('{"id":"q1","columns":[{"name":"a","type":"varchar"}],"data":[["a row"]');
          setTimeout(() => reply.destroy(), 50);
        });
        const cut = await failure(ask());
        expect(cut.message).toMatch(/closed before the end/);
        // The server may write an error it is given into its own log, whole.
        const shown = inspect([refused, cut], { depth: null });
        expect(shown).toContain("Not this");
        for (const kept of [secret, basic]) expect(shown).not.toContain(kept);
        await connection.close();
      });
      expect(lines).toEqual([]);
    },
  );

  it.each(signedIn)(
    "keeps %s out of every error, stop, and line, wherever in its answers the server repeats it",
    async (_, secret, settings) => {
      const held = "password" in settings ? [secret, basic] : [secret];
      const said = held.join(" ");
      const error = {
        message: said,
        errorName: said,
        errorType: said,
        failureInfo: { type: said },
      };
      const failing = (errorName: string) =>
        pages(document(page({ next: 1 })), document(page({ error: { ...error, errorName } })));
      const headers = { "Retry-After": said, Location: `https://${secret}.example/`, Server: said };
      const info =
        (version: unknown): Script =>
        ({ path }, reply) => {
          if (path !== "/v1/info") return false;
          json(reply, { nodeVersion: { version }, environment: said, starting: false });
          return true;
        };
      const ask = (on: Connection) => rows(on, "SELECT 1 AS one");
      const test = (on: Connection) => on.test();
      const answers: [Script, (on: Connection) => Promise<unknown>][] = [
        [failing(said), ask],
        [failing("PERMISSION_DENIED"), ask],
        [failing("EXCEEDED_LOCAL_MEMORY_LIMIT"), ask],
        [failing("QUERY_REJECTED"), ask],
        ...[302, 400, 401, 403, 404, 410, 500].map((code): (typeof answers)[number] => [
          pages(status(code, said, headers)),
          ask,
        ]),
        [pages(status(200, said, headers)), ask],
        [pages(document({ ...page({}), nextUri: said })), ask],
        [pages(document(page({ columns: ONE, data: [[said]] }))), ask],
        [info(said), test],
        [info(`417 ${said}`), test],
        [pages(status(500, said, headers)), test],
      ];
      const shown: unknown[] = [];
      const lines = await written(context, async (heard) => {
        for (const [script, work] of answers) {
          const connection = await connect(
            await standInFor({ tls: tls() }, script),
            { ...secure(), ...settings },
            heard,
          );
          shown.push(await failure(work(connection)));
        }
        // The version the server names is told, by its number alone.
        const versioned = await standInFor({ tls: tls() }, (received, reply) => {
          if (received.path === "/v1/info") return info(`476 ${said}`)(received, reply);
          return pages(document(page({ columns: ONE, data: [[1]] })))(received, reply);
        });
        const tested = await connect(versioned, { ...secure(), ...settings }, heard);
        expect(await tested.test()).toEqual({ version: "Trino 476" });
        // What answers a stop, first by its status and then in its page.
        const running = pages(document(page({ next: 1 })), () => undefined);
        for (const answers of [
          [status(500, said, headers)],
          [status(404, said, headers), document({ ...page({ error }), id: said })],
        ]) {
          const { outcomes, lingering } = stopping();
          let stopped = false;
          const standIn = await standInFor({ tls: tls() }, (received, reply) => {
            stopped ||= received.method === "DELETE";
            const answer = stopped ? answers.shift() : undefined;
            if (answer === undefined) return running(received, reply);
            answer(reply);
            return true;
          });
          const connection = await connect(standIn, { ...secure(), ...settings }, heard);
          await failure(run(connection, "SELECT 1", [], [], { lingering, timeoutMs: STOPPED_MS }));
          const [outcome] = await Promise.all(outcomes);
          expect(outcome).toMatchObject({ confirmed: false });
          shown.push(outcome);
        }
        // Why its tables could not be read, which a listing gives with them.
        const { user } = signIn;
        const signedInAs =
          "password" in settings ? { user, password: secret } : { user, token: secret };
        const unreadable = await standInFor(
          { tls: tls(), signIn: signedInAs },
          ({ body }, reply) => {
            // Every table fails, and the catalog's own list of columns does not.
            if (!/schema\.columns/.test(body) || body.includes("'information_schema'"))
              return false;
            json(reply, page({ error: { ...error, errorName: "GENERIC_INTERNAL_ERROR" } }));
            return true;
          },
        );
        const listing = await connect(unreadable, { ...secure(), ...settings }, heard);
        for await (const tables of listing.introspect()) {
          for (const { unread } of tables) expect(unread).toContain("[hidden]");
          shown.push(tables);
        }
      });
      expect(shown).toHaveLength(answers.length + 4);
      const all = inspect(shown, { depth: null });
      expect(all).toContain("[hidden]");
      for (const kept of held) expect(all).not.toContain(kept);
      expect(lines).toEqual([]);
    },
    60_000,
  );

  it("keeps a password out of an error that repeats the request", async () => {
    const standIn = await standInFor({ tls: tls() }, ({ headers }, reply) => {
      status(500, `Not this: Authorization: ${headers.authorization}, ${signIn.password}`)(reply);
      return true;
    });
    const connection = await connect(standIn, withPassword(), context);
    const shown = JSON.stringify((await failure(rows(connection, "SELECT 1 AS one"))).toBody());
    expect(shown).toContain("Not this: Authorization: Basic [hidden], [hidden]");
    expect(shown).not.toContain(basic);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["a password in the clear", { signIn: "password", password: "p" }, /encrypted connection/],
    ["a token in the clear", { signIn: "token", token: "t" }, /encrypted connection/],
    ["no password", { signIn: "password", tls: "verify" }, /Enter the password/],
    ["no token", { signIn: "token", tls: "verify" }, /Enter the token/],
    ...[" x", "x\n", "x\u00a0", " "].map((token): [string, Record<string, unknown>, RegExp] => [
      `blanks in ${JSON.stringify(token)} for the token`,
      { signIn: "token", token, tls: "verify" },
      /without the spaces or line breaks around it/,
    ]),
    ["a token of two lines", { signIn: "token", token: "a\nb", tls: "verify" }, /as it was issued/],
    ["a user name with a line's end", { user: "a\r\nX-Trino-Role: admin" }, /plain letters/],
    ["a catalog with a line's end", { catalog: "a\nb" }, /plain letters/],
    ["a schema with a line's end", { schema: "a\r\nb" }, /plain letters/],
    ["no catalog", { catalog: "" }, /catalog/],
    ["a limit that is no number", { maxReadGigabytes: "all" }, /number of gigabytes/],
  ])("refuses %s before it connects", async (_, extra, words) => {
    const connecting = trinoDriver().connect(
      trinoSettings(1, extra) as FormValue,
      contextFor("trino"),
    );
    const error = await failure(connecting);
    expect(error).toMatchObject({ code: "invalid-request" });
    expect(error.message).toMatch(words);
  });
});

describe("what a server answers", () => {
  /** What a run on a stand-in with this script ends with. */
  const ending = async (script: Script, extra: Partial<RunOptions> = {}) => {
    const standIn = await standInFor({}, script);
    const connection = await connect(standIn);
    return failure(rows(connection, "SELECT 1 AS one", [], [], extra));
  };

  it("asks again where a load balancer or Trino says to, and reads the rows once", async () => {
    let refusals = 0;
    const answers = pages(
      document(page({ next: 1 })),
      document(page({ next: 2, columns: ONE, data: [[1]] })),
      document(page({ columns: ONE, data: [[2]] })),
    );
    const standIn = await standInFor({}, (received, reply) => {
      // Each request twice: refused, then answered.
      if (refusals++ % 2 === 0) {
        const [code, headers] =
          refusals % 4 === 1 ? ([503, {}] as const) : ([429, { "Retry-After": "0" }] as const);
        reply.writeHead(code, headers).end();
        return true;
      }
      return answers(received, reply);
    });
    const connection = await connect(standIn);
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"], ["2"]]);
    expect(standIn.received).toHaveLength(6);
  });

  it("asks again on a connection closed before it was answered", async () => {
    let cut = false;
    const answers = pages(
      document(page({ next: 1 })),
      document(page({ columns: ONE, data: [[1]] })),
    );
    const standIn = await standInFor({}, (received, reply) => {
      if (received.method === "GET" && !cut) {
        cut = true;
        reply.destroy();
        return true;
      }
      return answers(received, reply);
    });
    const connection = await connect(standIn);
    expect(await rows(connection, "SELECT 1 AS one")).toEqual([["1"]]);
  });

  it("says how long it asks to wait, where that is longer than Novi waits", async () => {
    const error = await ending(pages(status(429, "", { "Retry-After": "600" })));
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(error.message).toMatch(/asks to wait 600 seconds/);
  });

  it.each<[string, (reply: http.ServerResponse) => void, string, RegExp]>([
    [
      "a redirect",
      status(302, "", { Location: "https://login.example.com/" }),
      "datasource-unavailable",
      /another address/,
    ],
    ["a page of HTML", status(200, "<html>Sign in</html>"), "datasource-unavailable", /as Trino/],
    ["another service", status(404, "no such page"), "datasource-unavailable", /client protocol/],
    ["no sign-in", status(401, "Unauthorized"), "datasource-unavailable", /refused to sign in/],
    [
      "sign-in in the clear",
      status(403, "Authentication over HTTP is not enabled"),
      "datasource-unavailable",
      /over TLS only/,
    ],
    ["an account it turns away", status(403, "no"), "datasource-unavailable", /then refused it/],
    ["an error of its own", status(500, "boom"), "datasource-unavailable", /status 500.*boom/],
  ])("%s, in words a person can act on", async (_, answer, code, words) => {
    const error = await ending(pages(answer));
    expect(error).toMatchObject({ code });
    expect(error.message).toMatch(words);
  });

  it.each<[string, Script]>([
    ["a page cut short", pages(status(200, '{"id":"q1","columns":[{"name":"one"'))],
    ["a page that is no document", pages(document([1, 2]))],
    ["a page that names no statement", pages(document({ stats: {} }))],
    ["a next page elsewhere", pages(document(page({ next: "http://127.0.0.1/admin" })))],
    [
      "a next page outside the statements",
      pages(document(page({ next: "/v1/statement/../../admin" }))),
    ],
    ["a next page that is no address", pages(document({ ...page({}), nextUri: 7 }))],
    [
      "a page that names itself as the next",
      pages(document(page({ next: 1 })), document(page({ next: 1 }))),
    ],
    [
      "pages that lead back to one another",
      pages(
        document(page({ next: 1 })),
        document(page({ next: 2, columns: ONE, data: [[1]] })),
        document(page({ next: 1, columns: ONE, data: [[2]] })),
      ),
    ],
    [
      // Not numbered as Trino's own are.
      "pages of other addresses that lead back to one another",
      ({ path }, reply) => {
        const next = path.endsWith("/a") ? "b" : "a";
        json(reply, page({ next: `/v1/statement/other/${next}`, columns: ONE }));
        return true;
      },
    ],
    [
      "a page that goes back to the queue",
      pages(
        document(page({ next: 1 })),
        document(page({ next: "/v1/statement/queued/q1/slug/2", columns: ONE })),
      ),
    ],
    ...(
      [
        ["another name", [["other", "integer"]]],
        ["another type", [["one", "varchar"]]],
        ["one column more", [...ONE, ["two", "integer"]]],
        ["no column", []],
      ] as [string, [string, string][]][]
    ).map(([what, columns]): [string, Script] => [
      `a page that describes other columns than the first: ${what}`,
      pages(
        document(page({ next: 1 })),
        document(page({ next: 2, columns: ONE, data: [[1]] })),
        document(page({ columns, data: [[2]] })),
      ),
    ]),
    [
      "columns that differ after the rows",
      pages(
        document(page({ next: 1 })),
        document(page({ next: 2, columns: ONE, data: [[1]] })),
        document({ id: "q1", data: [[2]], columns: [{ name: "other", type: "integer" }] }),
      ),
    ],
    [
      // Trino writes a row as a list of its fields' values, which only the signature names.
      "a page whose type has its fields in another order, by the same name and type",
      pages(
        document(page({ next: 1 })),
        document(page({ next: 2, columns: pair("first", "last"), data: [[[11, 12]]] })),
        document(page({ columns: pair("last", "first"), data: [[[21, 22]]] })),
      ),
    ],
    [
      "a later page of rows that describes no columns",
      pages(
        document(page({ next: 1 })),
        document(page({ next: 2, columns: ONE, data: [[1]] })),
        document(page({ data: [[2]] })),
      ),
    ],
    ...["failed", 7, ["failed"], true].map((error): [string, Script] => [
      `an error that is ${JSON.stringify(error)}`,
      pages(document({ ...page({ columns: ONE, data: [[1]] }), error })),
    ]),
    [
      "a statement that failed and does not say of what",
      pages(document(page({ columns: ONE, data: [[1]], stats: { state: "FAILED" } }))),
    ],
    [
      // Which would read past the error as a part of the warnings.
      "an error with no comma before it",
      pages(
        status(
          200,
          JSON.stringify({
            ...page({ columns: ONE, data: [[1]] }),
            error: { message: "no", errorName: "GENERIC_USER_ERROR" },
          }).replace('[],"error"', '[] "error"'),
        ),
      ),
    ],
    [
      "a page of another statement",
      pages(
        document(page({ next: 1 })),
        document({ ...page({ columns: ONE, data: [[1]] }), id: "q2" }),
      ),
    ],
    ["columns without types", pages(document({ id: "q1", columns: [{ name: "one" }] }))],
    ["rows before their columns", pages(document(page({ next: 1, data: [[1]] })))],
    ["a row that is no list", pages(document(page({ columns: ONE, data: [{ one: 1 }] })))],
    ["a row of two values", pages(document(page({ columns: ONE, data: [[1, 2]] })))],
    ["rows that are no list", pages(document(page({ columns: ONE, data: { 0: [1] } })))],
    [
      "rows given twice",
      pages(status(200, '{"id":"q1","columns":[{"name":"a","type":"date"}],"data":[],"data":[]}')),
    ],
    [
      "a value that is not of its column's type",
      pages(document(page({ columns: ONE, data: [["1"]] }))),
    ],
    [
      "columns without an end",
      pages((reply) => {
        reply.writeHead(200);
        reply.write('{"id":"q1","columns":[');
        const more = () => {
          while (!reply.destroyed && reply.write(`{"name":"${"x".repeat(100_000)}"},`));
          if (!reply.destroyed) reply.once("drain", more);
        };
        more();
      }),
    ],
  ])("refuses %s", async (_, script) => {
    const error = await ending(script);
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(error.message).toMatch(/did not answer as Trino does/);
  });

  it("gives no row of a page that has not described its columns, though the result is cut in it", async () => {
    const text: [string, string][] = [["price", "varchar"]];
    const later = (parts: Record<string, unknown>) =>
      pages(
        document(page({ next: 1 })),
        document(page({ next: 2, columns: text, data: [["one"]] })),
        document({ id: "q1", ...parts }),
      );
    const data = [["two"], ["x".repeat(70_000)]];
    const columns = (name: string) => [{ name, type: "varchar", typeSignature: undefined }];
    const read = async (script: Script) => {
      const given: DriverValue[][] = [];
      const connection = await connect(await standInFor({}, script));
      const handle = await run(connection, "SELECT price", [], [], { maxBytes: 80 });
      const batches = handle.batches[Symbol.asyncIterator]();
      const reading = (async () => {
        for (;;) {
          const { done, value } = await batches.next();
          if (done) return value;
          given.push(...value);
        }
      })();
      return { given, end: await reading.catch((error: unknown) => error) };
    };
    // The long value is past what the run may read, and ends it before the page does.
    const cut = await read(later({ columns: columns("price"), data }));
    expect(cut).toMatchObject({ given: [["one"], ["two"]], end: { complete: false } });
    const renamed = await read(later({ data, columns: columns("quantity") }));
    expect(renamed.end).toMatchObject({ code: "datasource-unavailable" });
    expect(renamed.given).not.toContainEqual(["two"]);
  });

  it("ends a result whose connection closed among its rows with an error, never as if whole", async () => {
    const error = await ending(
      pages((reply) => {
        reply.writeHead(200, { "Content-Length": "100000" });
        reply.write('{"id":"q1","columns":[{"name":"one","type":"integer"}],"data":[[1],[2]');
        setTimeout(() => reply.destroy(), 50);
      }),
    );
    expect(error).toMatchObject({ code: "query-failed" });
    expect(error.message).toMatch(/closed before the end/);
  });

  it.each<[name: string, message: string, code: string, words: RegExp, type?: string]>([
    ["PERMISSION_DENIED", "Access Denied: Cannot select", "forbidden", /may not read this/],
    [
      "PERMISSION_DENIED",
      "Access Denied: Cannot set system session property query_max_run_time",
      "forbidden",
      /may not set query_max_run_time/,
    ],
    ["CATALOG_NOT_FOUND", "no", "datasource-unavailable", /no catalog named "lake"/],
    ["CATALOG_UNAVAILABLE", "no", "datasource-unavailable", /cannot reach/],
    ["EXCEEDED_SCAN_LIMIT", "no", "query-failed", /reads more data than/],
    ["EXCEEDED_TIME_LIMIT", "no", "query-timeout", /time limit of its own/],
    ["EXCEEDED_CPU_LIMIT", "no", "query-timeout", /time limit of its own/],
    ["EXCEEDED_LOCAL_MEMORY_LIMIT", "no", "query-failed", /ran out of the resources/],
    ["EXCEEDED_SOMETHING_NEW", "no", "query-failed", /ran out of the/, "INSUFFICIENT_RESOURCES"],
    ["CLUSTER_OUT_OF_MEMORY", "no", "datasource-unavailable", /no room/],
    ["QUERY_QUEUE_FULL", "no", "datasource-unavailable", /no room/],
    ["SERVER_STARTING_UP", "no", "datasource-unavailable", /starting up/],
    ["QUERY_TEXT_TOO_LARGE", "no", "query-failed", /longer than Trino takes/],
    ["ADMINISTRATIVELY_KILLED", "no", "query-failed", /stopped in Trino/],
    ["ABANDONED_QUERY", "no", "query-failed", /not read for some minutes/],
    [
      "QUERY_REJECTED",
      "Filter required on shop.orders for at least one of the partition columns: day",
      "query-failed",
      /filter on a column it is partitioned by/,
    ],
    ["QUERY_REJECTED", "Too many joins", "query-failed", /could not run this query/],
    ["DIVISION_BY_ZERO", "Division by zero", "query-failed", /could not run this query/],
  ])("%s (%s) as %s", async (errorName, message, code, words, errorType = "USER_ERROR") => {
    const error = await ending(
      pages(
        document(page({ next: 1 })),
        document(page({ error: { message, errorName, errorType } })),
      ),
    );
    expect(error).toMatchObject({ code });
    expect(error.message).toMatch(words);
  });

  it("keeps the password out of every error, whatever the server says of it", () => {
    const place = { host: "h", port: 1, catalog: "lake", secrets: ["hunter2-long"] };
    const said = "given novi:hunter2-long and hunter2-long";
    for (const error of [
      new TrinoFailure({ message: said, errorName: "GENERIC_USER_ERROR" }),
      new TrinoFailure({ message: said, errorName: "PERMISSION_DENIED" }),
      new TrinoFailure({ message: said, errorName: "EXCEEDED_LOCAL_MEMORY_LIMIT" }),
      new TrinoRefusal(500, said, undefined, null),
      new Error(said),
    ]) {
      const shown = JSON.stringify((trinoError(error, place) as NoviError).toBody());
      expect(shown).toContain("[hidden]");
      expect(shown).not.toContain("hunter2");
    }
  });
});

describe("a stop", () => {
  const paged = [
    document(page({ next: 1 })),
    document(page({ next: 2, columns: [["a", "bigint"]] })),
  ];

  it("is confirmed once Trino says the statement ended", async () => {
    const standIn = await standInFor();
    const connection = await connect(standIn);
    expect(await stopRunning(standIn, connection)).toEqual([{ confirmed: true }]);
    expect(standIn.running(`novi-run-${TEST_RUN}`)).toBeNull();
    expect(standIn.problems).toEqual([]);
  });

  type Answers = ((reply: http.ServerResponse) => void)[];
  /** How the stop of a statement ends that `running` answers, and never whole; and after how long, where `answers` are given from its `DELETE` on. */
  const stopWhile = async (running: Script, answers: Answers) => {
    let stopped = false;
    const standIn = await standInFor({}, (received, reply) => {
      stopped ||= received.method === "DELETE";
      if (!stopped) return running(received, reply);
      const answer = answers.shift();
      if (answer === undefined) reply.destroy();
      else answer(reply);
      return true;
    });
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    const started = Date.now();
    const work = run(connection, "SELECT 1", [], [], { lingering, timeoutMs: STOPPED_MS });
    await work.then(
      (handle) => handle.batches[Symbol.asyncIterator]().return?.(),
      // One that is not even planned is stopped by its time.
      () => undefined,
    );
    const [outcome] = await Promise.all(outcomes);
    expect(answers).toEqual([]);
    const asked = standIn.received.map(({ method, path }) => `${method} ${path}`);
    return { outcome, ms: Date.now() - started, asked };
  };
  /** The same for a statement that executes. */
  const stopOf = (...answers: Answers) =>
    stopWhile(
      pages(...paged, () => undefined),
      answers,
    );
  const last = document(page({ error: { message: "Query was canceled" } }));

  it.each<[string, ((reply: http.ServerResponse) => void)[]]>([
    ["says it cancelled it, and then has its page no more (404)", [status(204), status(404)]],
    ["says it cancelled it, and then fails at its page (500)", [status(204), status(500)]],
    ["knows the page no more, and gives the statement's last", [status(404), last]],
    ["names another page, and then the last", [status(410), document(page({ next: 3 })), last]],
  ])("is confirmed where Trino %s", async (_, answers) => {
    expect((await stopOf(...answers)).outcome).toEqual({ confirmed: true });
  });

  it.each<[string, ((reply: http.ServerResponse) => void)[], RegExp]>([
    ["refuses it", [status(500, "no")], /request to stop the statement was refused/],
    // As a page asked for out of its turn is, or by another coordinator behind the same address.
    ["knows neither the page (404)", [status(404), status(404)], /did not say that .* ended/],
    [
      "says it cancelled it and then goes on",
      [status(204), document(page({ next: 3 })), status(404)],
      /did not say that .* ended/,
    ],
    [
      "gives a page that names itself as the next",
      [status(404), document(page({ next: 2 }))],
      /not answered as Trino answers/,
    ],
    [
      "gives another statement's last page",
      [status(404), document({ ...page({}), id: "q2" })],
      /not answered as Trino answers/,
    ],
  ])(
    "is not confirmed where Trino %s, and settles once the statement's own time has passed",
    async (_, answers, words) => {
      const { outcome, ms } = await stopOf(...answers);
      expect(outcome).toMatchObject({ confirmed: false });
      expect(outcome?.confirmed === false && outcome.reason).toMatch(words);
      expect(outcome?.confirmed === false && outcome.reason).toMatch(/waited out/);
      // The run's limit and its margin.
      expect(ms).toBeGreaterThanOrEqual(STOPPED_MS + MARGIN_MS - 5);
    },
    20_000,
  );

  const QUEUED = "/v1/statement/queued/q1/slug";
  /** A statement posted, whose first page, at `path`, never comes. */
  const waitingAt =
    (path: string): Script =>
    (received, reply) => {
      if (received.method === "POST") json(reply, page({ next: path }));
      return true;
    };

  // Trino answers 204 for a queued statement before it is created, and cancels it only then.
  it.each<[string, string, Answers]>([
    [
      "a queued statement, and has its page no more (404)",
      `${QUEUED}/1`,
      [status(204), status(404)],
    ],
    [
      "a queued statement that is still queued then",
      `${QUEUED}/1`,
      [status(204), document(page({ next: `${QUEUED}/2` })), status(404)],
    ],
    [
      "a page whose address is not Trino's own",
      "/v1/statement/routed/q1/1",
      [status(204), status(404)],
    ],
    [
      "one stage of a statement alone",
      "/v1/statement/executing/partialCancel/q1/0/slug/1",
      [status(204), status(404)],
    ],
    ["another statement's page", "/v1/statement/executing/q2/slug/1", [status(204), status(404)]],
  ])(
    "is not confirmed where Trino says that it cancelled %s",
    async (_, path, answers) => {
      const { outcome, ms } = await stopWhile(waitingAt(path), answers);
      expect(outcome).toMatchObject({ confirmed: false });
      expect(outcome?.confirmed === false && outcome.reason).toMatch(/did not say that .* ended/);
      expect(ms).toBeGreaterThanOrEqual(STOPPED_MS + MARGIN_MS - 5);
    },
    20_000,
  );

  it("of a queued statement is confirmed by its last page, and asked for again once it executes", async () => {
    const ended = await stopWhile(waitingAt(`${QUEUED}/1`), [status(204), last]);
    expect(ended.outcome).toEqual({ confirmed: true });
    const begun = await stopWhile(waitingAt(`${QUEUED}/1`), [
      status(204),
      document(page({ next: `${PAGE}/0` })),
      status(204),
      status(404),
    ]);
    expect(begun.outcome).toEqual({ confirmed: true });
    expect(begun.asked).toEqual([
      "POST /v1/statement",
      `GET ${QUEUED}/1`,
      `DELETE ${QUEUED}/1`,
      `GET ${QUEUED}/1`,
      `DELETE ${PAGE}/0`,
      `GET ${PAGE}/0`,
    ]);
  });

  it("keeps the place of a statement that is still being created, until it was and is cancelled", async () => {
    let created: (() => void) | undefined;
    const creation = new Promise<void>((resolve) => {
      created = resolve;
    });
    const standIn = await standInFor({ creation: () => creation });
    const connection = await connect(standIn);
    const controller = new AbortController();
    const { outcomes, lingering } = stopping();
    const first = run(connection, "SELECT 1 AS one", [], [], {
      signal: controller.signal,
      lingering,
    });
    first.catch(() => undefined);
    const wasAsked = (start: string) =>
      standIn.received.some(({ method, path }) => `${method} ${path}`.startsWith(start));
    while (!wasAsked("GET /v1/statement/queued/")) await sleep(5);
    controller.abort();
    expect(await failure(first)).toMatchObject({ code: "query-cancelled" });
    while (!wasAsked("DELETE /v1/statement/queued/")) await sleep(5);
    let settled = false;
    void Promise.all(outcomes).then(() => {
      settled = true;
    });
    await sleep(400);
    // The 204 was had long since, and the statement may still run: the run's place among the
    // source's is held until this settles.
    expect([standIn.idle, settled]).toEqual([false, false]);
    created?.();
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    expect(standIn.idle).toBe(true);
    expect(standIn.problems).toEqual([]);
  });

  it("is sent while statements hold every connection", async () => {
    let asked: (() => void) | undefined;
    const holding = new Promise<void>((resolve) => {
      asked = resolve;
    });
    let stopped = false;
    const answers = pages(document(page({ next: 1 })), () => asked?.());
    const standIn = await standInFor({}, (received, reply) => {
      if (received.method === "DELETE") stopped = true;
      if (!stopped || received.method === "DELETE") return answers(received, reply);
      status(404)(reply);
      return true;
    });
    // One connection, held by a page that never comes.
    const connection = await connect(standIn);
    const controller = new AbortController();
    const { outcomes, lingering } = stopping();
    const running = run(connection, "SELECT 1", [], [], { signal: controller.signal, lingering });
    running.catch(() => undefined);
    await holding;
    controller.abort();
    await failure(running);
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
  });

  it("asks nothing of a statement Trino has not started", async () => {
    const controller = new AbortController();
    // The statement arrives, and is stopped before it is answered.
    const standIn = await standInFor({}, () => {
      controller.abort();
      return true;
    });
    const connection = await connect(standIn);
    const { outcomes, lingering } = stopping();
    const running = run(connection, "SELECT 1", [], [], { signal: controller.signal, lingering });
    expect(await failure(running)).toMatchObject({ code: "query-cancelled" });
    expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    expect(standIn.received.map((each) => each.method)).toEqual(["POST"]);
  });
});

describe("the connection test", () => {
  it("looks for the host again where it was not found the first time", async () => {
    const standIn = await standInFor();
    const found = contextFor("trino");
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

  it("refuses a Trino older than the statements it is sent", async () => {
    const standIn = await standInFor({ version: "417" });
    const error = await failure((await connect(standIn)).test());
    expect(error.message).toMatch(/runs Trino 417; Novi needs 418 or later/);
  });

  it("goes on where what stands before Trino does not pass on what version it is", async () => {
    const standIn = await standInFor({}, ({ path }, reply) => {
      if (path !== "/v1/info") return false;
      reply.writeHead(404).end();
      return true;
    });
    expect(await (await connect(standIn)).test()).toEqual({ version: "Trino" });
  });

  it("says so while the server starts", async () => {
    const standIn = await standInFor({}, ({ path }, reply) => {
      if (path !== "/v1/info") return false;
      json(reply, { nodeVersion: { version: "476" }, starting: true });
      return true;
    });
    expect((await failure((await connect(standIn)).test())).message).toMatch(/starting up/);
  });
});

describe("the names a form offers", () => {
  const standIns: TrinoStandIn[] = [];
  beforeEach(() => {
    standIns.length = 0;
  });
  const list = async (which: string, search: string, extra: Record<string, unknown> = {}) => {
    const standIn = await standInFor();
    standIns.push(standIn);
    const offered = await trinoDriver().listChoices?.(
      trinoSettings(standIn.port, extra) as FormValue,
      contextFor("trino"),
      {
        list: which,
        search,
        limit: 1,
        signal: new AbortController().signal,
        heldSecret: () => undefined,
      },
    );
    expect(standIn.problems).toEqual([]);
    return offered;
  };

  it("are the server's catalogs, before one is chosen", async () => {
    expect(await list("catalogs", "", { catalog: "" })).toEqual({ choices: ["empty"], more: 1 });
    expect(await list("catalogs", "LAK", { catalog: "" })).toEqual({ choices: ["lake"], more: 0 });
  });

  it("are the catalog's schemas, of which no more are asked for than are shown and one", async () => {
    expect(await list("schemas", "SH")).toEqual({ choices: ["shop"], more: 0 });
    // There are more, and how many was not asked.
    expect(await list("schemas", "")).toEqual({ choices: ["archive"], more: null });
    // What a person types is a value, and neither a pattern nor SQL.
    expect(await list("schemas", "%")).toEqual({ choices: [], more: 0 });
    expect(await list("schemas", "' OR '1'='1")).toEqual({ choices: [], more: 0 });
    const sent = standIns.flatMap(posted).map(({ body }) => body);
    expect(sent).toHaveLength(4);
    for (const body of sent) expect(body).toMatch(/LIMIT 2\b/);
  });
});

describe("a listing", () => {
  /** A catalog of two schemas, one with `count` tables, as Trino's own statements read it. */
  const catalog = (count: number) => {
    const asked: { text: string; params: readonly string[] }[] = [];
    const names = Array.from({ length: count }, (_, index) => `t${String(index).padStart(6, "0")}`);
    const read: OwnRows = async (text, params = []) => {
      asked.push({ text, params });
      const [schema = "", ...rest] = params;
      if (/schemata/.test(text))
        return [["big"], ["small"]].filter(([name = ""]) => name >= schema);
      if (/table_comments/.test(text)) throw new NoviError("forbidden", "no comments for you");
      const all = schema === "big" ? names : ["only"];
      if (/information_schema\.tables/.test(text)) {
        const after = rest[0] ?? "";
        const from = all.findIndex((name) => name > after);
        const most = Number(/LIMIT (\d+)/.exec(text)?.[1]);
        return from < 0
          ? []
          : all.slice(from, from + most).map((name) => [name, "MATERIALIZED VIEW"]);
      }
      return rest.map((name) => [name, "id", "bigint", "NO", "", null]);
    };
    return { asked, read, names };
  };
  /** What the listing asks by, where no failure is a table's. */
  const own = (rows: OwnRows) => ({ rows, failure: () => null });
  const all = async (tables: AsyncIterable<IntrospectedTable[]>) => {
    const listed: string[] = [];
    let largest = 0;
    for await (const each of tables) {
      largest = Math.max(largest, each.length);
      for (const table of each) {
        expect(table.columns).toHaveLength(1);
        listed.push(`${table.schema}.${table.name}`);
      }
    }
    return { listed, largest };
  };

  it("reads a schema of many tables in pages, a hundred tables' columns at a time", async () => {
    const { asked, read, names } = catalog(12_000);
    const { listed, largest } = await all(tablesOf(own(read), "lake", {}));
    expect(listed).toEqual([...names.map((name) => `big.${name}`), "small.only"]);
    expect(largest).toBe(100);
    // Each statement names its schema, and at most a hundred tables: as many as Trino looks up by name.
    const columns = asked.filter(({ text }) => /schema\.columns/.test(text));
    expect(Math.max(...columns.map(({ params }) => params.length))).toBe(101);
    expect(asked.filter(({ text }) => /schema\.tables/.test(text))).toHaveLength(4);
    // Comments are asked for once a schema, and tables listed without where they are refused.
    expect(asked.filter(({ text }) => /table_comments/.test(text))).toHaveLength(2);
  });

  it("binds the names it asks about, and writes none into a statement", async () => {
    const name = `x'); DROP TABLE "orders"; --`;
    const asked: { text: string; params: readonly string[] }[] = [];
    const read: OwnRows = async (text, params = []) => {
      asked.push({ text, params });
      if (/schemata/.test(text)) return [[name]];
      if (/information_schema\.tables/.test(text)) {
        return params[1] === "" ? [[name, "BASE TABLE"]] : [];
      }
      return /table_comments/.test(text) ? [] : [[name, name, "bigint", "NO", "", null]];
    };
    const { listed } = await all(tablesOf(own(read), name, {}));
    expect(listed).toEqual([`${name}.${name}`]);
    expect(asked.map(({ text }) => text).join()).not.toContain("DROP");
    expect(asked.find(({ text }) => /table_comments/.test(text))?.params).toEqual([name, name]);
    expect(asked.find(({ text }) => /schema\.columns/.test(text))?.params).toEqual([name, name]);
  });

  it("holds no more of what the catalog says than its bound, every row together", async () => {
    const megabyte = JSON.stringify(["x".repeat(1024 * 1024 - 4)]);
    let given = 0;
    let stopped = false;
    const statement: PagedStatement = {
      ...{ id: "q1", ended: false, held: 0, dropped: 0 },
      row: async (limit) => {
        if (megabyte.length > limit) return TOO_LONG;
        given += 1;
        return megabyte;
      },
      stop: async () => {
        stopped = true;
        return { confirmed: true };
      },
    };
    const reading = ownRows(
      statement,
      async () => ["a column"],
      () => ["a name"],
      { signal: undefined, limitMs: 60_000, late: () => new NoviError("query-timeout", "Late.") },
    );
    expect((await failure(reading)).message).toMatch(/says more at once than Novi reads/);
    expect([given, stopped]).toEqual([64, true]);
  });

  it("gives as a table's main time the first it is partitioned by, and none it only holds", async () => {
    const { read } = catalog(3);
    const partitioned: Record<string, (string | null)[][]> = {
      t000000: [["at", "timestamp(3)", "YES", "", null]],
      t000001: [
        ["at", "timestamp(3)", "YES", "", null],
        ["region", "varchar", "YES", "", "partition key"],
        ["day", "date", "YES", "", "partition key"],
        ["hour", "timestamp(0)", "YES", "", "partition key"],
      ],
      // A day kept as text is an administrator's to name.
      t000002: [["day", "varchar", "YES", "", "partition key"]],
    };
    const rows: OwnRows = async (text, params, signal) =>
      /schema\.columns/.test(text)
        ? Object.entries(partitioned)
            .filter(([name]) => params?.includes(name))
            .flatMap(([name, columns]) => columns.map((column) => [name, ...column]))
        : read(text, params, signal);
    const times: Record<string, string | null> = {};
    for await (const page of tablesOf(own(rows), "lake", {})) {
      for (const { name, mainTime } of page) if (name in partitioned) times[name] = mainTime;
    }
    expect(times).toEqual({ t000000: null, t000001: "day", t000002: null });
  });

  describe("of a table whose columns Trino does not give", () => {
    /** Each table listed: how many columns it has, or why it was not read. */
    const said = async (tables: AsyncIterable<IntrospectedTable[]>) => {
      const out: Record<string, unknown> = {};
      for await (const page of tables) {
        for (const { schema, name, columns, unread } of page) {
          out[`${schema}.${name}`] =
            unread === undefined ? columns.length : { columns: columns.length, unread };
        }
      }
      return out;
    };
    /** Fails every statement that asks for the columns of `customers`, as Trino tells of it. */
    const failing =
      (error: Record<string, unknown>): Script =>
      ({ method, body }, reply) => {
        if (method !== "POST" || !/schema\.columns/.test(body) || !body.includes("customers")) {
          return false;
        }
        json(reply, page({ error }));
        return true;
      };
    /** The names each statement for columns asked about. */
    const asked = (standIn: TrinoStandIn) =>
      posted(standIn)
        .filter(({ body }) => /schema\.columns/.test(body))
        .map(({ body }) =>
          ["old_orders", "big_orders", "customers", "orders", "types_demo"].filter((name) =>
            new RegExp(`\\b${name}\\b`).test(body),
          ),
        );

    it("says that one it leaves out was not read, and goes on", async () => {
      const { read } = catalog(250);
      const silent: OwnRows = async (text, params, signal) =>
        (await read(text, params, signal)).filter(
          ([name]) => !/schema\.columns/.test(text) || name !== "t000120",
        );
      const { "big.t000120": gone, ...others } = await said(tablesOf(own(silent), "lake", {}));
      expect(gone).toEqual({
        columns: 0,
        unread: "Trino gave no columns for this table. Check that it can be queried in Trino.",
      });
      expect(Object.keys(others)).toHaveLength(250);
      expect(new Set(Object.values(others))).toEqual(new Set([1]));
    });

    it("finds the one that fails the statement for a page of them, and says why in Trino's words", async () => {
      const message = "Failed to read table metadata: s3://lake/customers/1.json";
      const standIn = await standInFor(
        {},
        failing({ message, errorName: "ICEBERG_INVALID_METADATA", errorType: "EXTERNAL" }),
      );
      const connection = await connect(standIn);
      expect(await said(connection.introspect())).toEqual({
        "archive.old_orders": 2,
        "shop.big_orders": 5,
        "shop.customers": { columns: 0, unread: message },
        "shop.orders": 5,
        "shop.types_demo": 14,
      });
      expect(asked(standIn)).toEqual([
        ["old_orders"],
        ["big_orders", "customers", "orders", "types_demo"],
        // One that was read before still can be, so it is a table's fault.
        ["old_orders"],
        ["big_orders", "customers"],
        ["big_orders"],
        ["customers"],
        ["orders", "types_demo"],
      ]);
    });

    it("ends, and lists none of them, where the engine fails for every table", async () => {
      // From the second statement for columns on, whatever it asks for.
      let statements = 0;
      const error = { message: "The metastore is down.", errorName: "HIVE_METASTORE_ERROR" };
      const standIn = await standInFor({}, ({ method, body }, reply) => {
        if (method !== "POST" || !/schema\.columns/.test(body)) return false;
        statements += 1;
        if (statements === 1) return false;
        json(reply, page({ error }));
        return true;
      });
      const connection = await connect(standIn);
      const listed: string[] = [];
      const work = (async () => {
        for await (const tables of connection.introspect()) {
          listed.push(...tables.map(({ name }) => name));
        }
      })();
      expect(await failure(work)).toMatchObject({
        code: "query-failed",
        details: { databaseMessage: "The metastore is down." },
      });
      expect(listed).toEqual(["old_orders"]);
      expect(asked(standIn)).toEqual([
        ["old_orders"],
        ["big_orders", "customers", "orders", "types_demo"],
        ["old_orders"],
      ]);
    });

    it.each<[string, (string | null)[][], string]>([
      ["a column without a type", [["b", null, "NO", "", null]], "without its name or its type"],
      [
        "a column without a name",
        [[null, "bigint", "NO", "", null]],
        "without its name or its type",
      ],
      [
        "a column twice",
        [
          ["b", "bigint", "NO", "", null],
          ["a", "bigint", "NO", "", "partition key"],
        ],
        "have the same name",
      ],
    ])(
      "publishes no field of one that Trino gives %s, and reads the others",
      async (_, more, why) => {
        const { read } = catalog(3);
        const flawed: OwnRows = async (text, params, signal) =>
          (await read(text, params, signal)).flatMap((row) => {
            if (!/schema\.columns/.test(text) || row[0] !== "t000001") return [row];
            return [
              ["t000001", "a", "bigint", "NO", "", null],
              ...more.map((each) => ["t000001", ...each]),
            ];
          });
        const tables: IntrospectedTable[] = [];
        for await (const page of tablesOf(own(flawed), "lake", {})) tables.push(...page);
        expect(tables.map(({ columns }) => columns.length)).toEqual([1, 0, 1, 1]);
        expect(tables[1]).toMatchObject({ name: "t000001", columns: [], partitionKey: [] });
        expect(tables[1]?.unread).toContain(why);
        expect(tables.filter(({ unread }) => unread !== undefined)).toHaveLength(1);
      },
    );

    it.each([
      ["CATALOG_NOT_AVAILABLE", "datasource-unavailable"],
      ["EXCEEDED_TIME_LIMIT", "query-timeout"],
      ["QUERY_QUEUE_FULL", "datasource-unavailable"],
    ])("ends for what no table is the cause of: %s", async (errorName, code) => {
      const standIn = await standInFor({}, failing({ message: "No.", errorName }));
      const connection = await connect(standIn);
      expect(await failure(said(connection.introspect()))).toMatchObject({ code });
    });
  });

  it("ends at a row that has not as many values as there are columns", async () => {
    // Six columns, and the second row has two of them.
    const names = [
      "table_name",
      "column_name",
      "data_type",
      "is_nullable",
      "comment",
      "extra_info",
    ];
    const columns = names.map((name): [string, string] => [name, "varchar"]);
    const data = [
      ["old_orders", "id", "bigint", "YES", null, null],
      ["old_orders", "closed"],
    ];
    const standIn = await standInFor({}, ({ method, body }, reply) => {
      if (method !== "POST" || !/schema\.columns/.test(body)) return false;
      json(reply, page({ columns, data }));
      return true;
    });
    const listing = all((await connect(standIn)).introspect());
    expect(await failure(listing)).toMatchObject({ code: "datasource-unavailable" });
  });

  it.each([
    ["a schema", /schemata/],
    ["a table", /schema\.tables/],
    ["the table of a column", /schema\.columns/],
  ])("ends where %s is listed without a name", async (_, of) => {
    const { read } = catalog(3);
    const nameless: OwnRows = async (text, params, signal) =>
      (await read(text, params, signal)).map((row) =>
        of.test(text) ? [null, ...row.slice(1)] : row,
      );
    await expect(all(tablesOf(own(nameless), "lake", {}))).rejects.toThrow(UnreadableAnswer);
  });

  it("goes on from the table it was stopped at, and lists the schemas asked for alone", async () => {
    const { asked, read } = catalog(5001);
    const after = { schema: "big", name: "t004999" };
    expect((await all(tablesOf(own(read), "lake", { after }))).listed).toEqual([
      "big.t005000",
      "small.only",
    ]);
    expect(asked.filter(({ text }) => /schema\.tables/.test(text))).toHaveLength(2);
    expect((await all(tablesOf(own(read), "lake", { schemas: ["small"] }))).listed).toEqual([
      "small.only",
    ]);
  });

  it("stops where it is told to", async () => {
    const { read } = catalog(300);
    const controller = new AbortController();
    const work = (async () => {
      for await (const _ of tablesOf(own(read), "lake", { signal: controller.signal })) {
        controller.abort();
      }
    })();
    // The names in hand are those of one schema, whose rest is not waited for.
    await expect(work).rejects.toMatchObject({ code: "query-cancelled" });
  });
});
