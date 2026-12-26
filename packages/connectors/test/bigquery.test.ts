import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { ClientRequest } from "node:http";
import { Readable } from "node:stream";
import { type NoviError, type ParamKind, valueAt } from "@novi/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Answer,
  BigqueryStandIn,
  type Instead,
  type Json,
  type JsonObject,
  refusalBody,
  type Seen,
  type WireField,
} from "../../../scripts/bigquery-test-service.ts";
import { readServiceAccount, Tokens } from "../src/drivers/bigquery/auth.ts";
import { Catalog } from "../src/drivers/bigquery/catalog.ts";
import {
  placeIn,
  readableBytes,
  readRefusal,
  ServiceError,
} from "../src/drivers/bigquery/failures.ts";
import { UnreadableAnswer } from "../src/drivers/bigquery/json.ts";
import { Rest, startedNothing } from "../src/drivers/bigquery/rest.ts";
import { Page } from "../src/drivers/bigquery/rows.ts";
import { PageTokens } from "../src/drivers/bigquery/tokens.ts";
import {
  baseTypeOf,
  queryParameters,
  readFields,
  readRow,
  temporalStorageOf,
} from "../src/drivers/bigquery/types.ts";
import {
  bigqueryDriver,
  type ConnectContext,
  type ConnectContextOptions,
  type Connection,
  collect,
  type DriverValue,
  type IntrospectedTable,
  type RunEnd,
  type RunOptions,
  type RunRead,
  type StopOutcome,
  TOO_LONG,
} from "../src/index.ts";
import { checkCapabilities } from "./support/conformance.ts";
import { contextFor } from "./support/languages.ts";
import { RecordingRoom } from "./support/room.ts";
import { TEST_RUN } from "./support/run-id.ts";

/**
 * The BigQuery driver against a stand-in for its REST API
 * (`scripts/bigquery-test-service.ts`), reached over plain HTTP on this machine:
 * nothing here goes to Google. What the real service does with what the
 * driver sends is the conformance suite's to say, on an account
 * `NOVI_TEST_BIGQUERY_KEY` names (`engines/bigquery.ts`).
 */

const BIGQUERY = "bigquery.googleapis.com";
const SIGN_IN = "oauth2.googleapis.com";
const QUERIES = "/bigquery/v2/projects/novi-test/queries";

let service: BigqueryStandIn;
/** The hosts looked up, in order. */
let asked: string[];
const opened: Connection[] = [];

beforeEach(async () => {
  asked = [];
  service = await new BigqueryStandIn().start();
  service.answers("SELECT 1 AS one", { schema: [{ name: "one", type: "INTEGER" }], rows: [["1"]] });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(opened.splice(0).map((connection) => connection.close()));
  await service.stop();
});

/** The context the server gives, every name leading to this machine. */
const context = (options: ConnectContextOptions = {}): ConnectContext =>
  contextFor("bigquery", {
    session: { settings: { time_zone: "UTC" } },
    lookup: async (host) => {
      asked.push(host);
      return [{ address: "127.0.0.1", family: 4 }];
    },
    ...options,
  });

async function connect(
  settings: Record<string, string | number> = {},
  options: ConnectContextOptions = {},
): Promise<Connection> {
  const driver = bigqueryDriver({ plainHttp: { port: service.port } });
  const connection = await driver.connect({ key: service.key(), ...settings }, context(options));
  opened.push(connection);
  return connection;
}

const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
  runId: TEST_RUN,
  signal: new AbortController().signal,
  timeoutMs: 20_000,
  ...extra,
});

/** Runs `text` to its end: every row, how they ended, and the handle. */
async function read(connection: Connection, text: string, extra: Partial<RunOptions> = {}) {
  const handle = await connection.run({ kind: "sql", text, params: [], kinds: [] }, options(extra));
  const rows: DriverValue[][] = [];
  const sizes: number[] = [];
  const batches = handle.batches[Symbol.asyncIterator]();
  for (;;) {
    const next = await batches.next();
    if (next.done) return { rows, sizes, end: next.value as RunEnd, handle };
    rows.push(...next.value);
    sizes.push(next.value.length);
  }
}

async function failure(work: Promise<unknown>): Promise<NoviError> {
  try {
    await work;
  } catch (error) {
    return error as NoviError;
  }
  throw new Error("Expected the work to fail.");
}

/** All an error says anywhere, to a person or to a log. */
const everythingOf = (error: unknown): string => {
  const { message, stack, cause } = error as Error;
  const body = (error as NoviError).toBody?.();
  return JSON.stringify([message, stack, String(cause ?? ""), body]);
};

/** What a run says of the stops it sends: give `lingering` to it. */
function stops() {
  const sent: Promise<StopOutcome>[] = [];
  return { sent, lingering: (stopped: Promise<StopOutcome>) => void sent.push(stopped) };
}

async function eventually(check: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("It did not come about in time.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const whole = (seen: Seen) => `${seen.host}${seen.path}`;
/** What a request that makes a job says of it. */
const jobIn = (seen: Seen | undefined) =>
  JSON.parse(seen?.body || "{}") as {
    jobReference?: { projectId?: string; jobId?: string; location?: string };
    configuration?: Record<string, unknown> & { query?: Record<string, unknown> };
  };
/** The requests that start a statement, and not those that only plan one. */
const isStart = (seen: Seen) =>
  seen.method === "POST" && seen.path.endsWith("/jobs") && !jobIn(seen).configuration?.dryRun;
const isPlan = (seen: Seen) => seen.body.includes('"dryRun":true');
const started = () => service.seen.filter(isStart);
const isStatus = (seen: Seen) => seen.method === "GET" && /\/jobs\/[^/]+$/.test(seen.path);
const isCancel = (seen: Seen) => seen.path.endsWith("/cancel");
/** The token a request carried. */
const carriedBy = (seen: Seen | undefined) => seen?.headers.authorization?.slice(7) ?? "";
const isPage = (seen: Seen) => seen.method === "GET" && seen.path.startsWith(`${QUERIES}/`);
const numbers = (count: number): Answer => ({
  schema: [{ name: "n", type: "INTEGER" }],
  rows: Array.from({ length: count }, (_, index) => [String(index + 1)]),
});

describe("BigQuery's types", () => {
  const field = (one: WireField) => {
    const [read] = readFields({ fields: [one] });
    if (read === undefined) throw new Error("There is no field.");
    return read;
  };

  it("are read by either of their names, with what limits them", () => {
    const cases: [WireField, string, string, string | null][] = [
      [{ name: "a", type: "INTEGER" }, "INT64", "integer", null],
      [{ name: "a", type: "INT64" }, "INT64", "integer", null],
      [{ name: "a", type: "FLOAT" }, "FLOAT64", "float", null],
      [{ name: "a", type: "BOOLEAN" }, "BOOL", "boolean", null],
      [{ name: "a", type: "NUMERIC" }, "NUMERIC", "decimal", null],
      [
        { name: "a", type: "NUMERIC", precision: "12", scale: "2" },
        "NUMERIC(12, 2)",
        "decimal",
        null,
      ],
      [{ name: "a", type: "BIGNUMERIC", precision: "40" }, "BIGNUMERIC(40)", "decimal", null],
      [{ name: "a", type: "STRING", maxLength: "20" }, "STRING(20)", "string", null],
      [
        { name: "a", type: "STRING", collation: "und:ci" },
        "STRING COLLATE 'und:ci'",
        "string",
        null,
      ],
      [{ name: "a", type: "BYTES" }, "BYTES", "binary", null],
      [{ name: "a", type: "DATE" }, "DATE", "date", "date"],
      [{ name: "a", type: "DATETIME" }, "DATETIME", "datetime", "local"],
      [{ name: "a", type: "TIMESTAMP" }, "TIMESTAMP", "datetime", "instant"],
      [
        { name: "a", type: "TIMESTAMP", timestampPrecision: "12" },
        "TIMESTAMP(12)",
        "datetime",
        "instant",
      ],
      [{ name: "a", type: "TIME" }, "TIME", "time", null],
      [{ name: "a", type: "JSON" }, "JSON", "json", null],
      [{ name: "a", type: "GEOGRAPHY" }, "GEOGRAPHY", "string", null],
      [{ name: "a", type: "INTERVAL" }, "INTERVAL", "string", null],
      [
        { name: "a", type: "RANGE", rangeElementType: { type: "DATE" } },
        "RANGE<DATE>",
        "string",
        null,
      ],
      [{ name: "a", type: "STRING", mode: "REPEATED" }, "ARRAY<STRING>", "json", null],
      [{ name: "a", type: "TIMESTAMP", mode: "REPEATED" }, "ARRAY<TIMESTAMP>", "json", null],
      [
        {
          name: "a",
          type: "RECORD",
          fields: [
            { name: "x", type: "INTEGER" },
            { name: "y", type: "STRING", mode: "REPEATED" },
          ],
        },
        "STRUCT<x INT64, y ARRAY<STRING>>",
        "json",
        null,
      ],
      // One made since: shown as text, and never taken for another.
      [{ name: "a", type: "NEWTYPE" }, "NEWTYPE", "unknown", null],
    ];
    for (const [wire, databaseType, base, storage] of cases) {
      const one = field(wire);
      expect({
        databaseType: one.databaseType,
        base: baseTypeOf(one),
        storage: temporalStorageOf(one),
      }).toEqual({ databaseType, base, storage });
    }
  });

  it("are read from their cells exactly", () => {
    const cell = (type: string, value: string | null) =>
      readRow(JSON.stringify({ f: [{ v: value }] }), [field({ name: "a", type })])[0];
    const cases: [string, string | null, unknown][] = [
      ["INTEGER", "9223372036854775807", "9223372036854775807"],
      [
        "BIGNUMERIC",
        "0.12345678901234567890123456789012345678",
        "0.12345678901234567890123456789012345678",
      ],
      ["NUMERIC", "1.5e-7", "1.5e-7"],
      ["FLOAT", "0.1", 0.1],
      ["FLOAT", "NaN", Number.NaN],
      ["FLOAT", "Infinity", Number.POSITIVE_INFINITY],
      ["FLOAT", "-Infinity", Number.NEGATIVE_INFINITY],
      ["BOOLEAN", "true", true],
      ["BOOLEAN", "false", false],
      ["STRING", "", ""],
      ["STRING", " kept ", " kept "],
      ["BYTES", "AQID", { byteLength: 3 }],
      ["DATE", "0001-01-01", "0001-01-01"],
      ["DATETIME", "2024-03-10T12:30:00.123456", "2024-03-10T12:30:00.123456"],
      ["TIMESTAMP", "1710073800123456", 1_710_073_800_123],
      // The millisecond that holds a time before 1970, not the one after it.
      ["TIMESTAMP", "-1", -1],
      ["TIMESTAMP", "-1000", -1],
      ["TIMESTAMP", "-62135596800000000", -62_135_596_800_000],
      ["TIME", "24:00:00", "24:00:00"],
      ["JSON", '{"a":12345678901234567890}', '{"a":12345678901234567890}'],
      ["STRING", null, null],
      ["TIMESTAMP", null, null],
    ];
    for (const [type, value, expected] of cases) {
      expect({ type, value, read: cell(type, value) }).toEqual({ type, value, read: expected });
    }
  });

  it("write records and lists as JSON a person reads, with every digit", () => {
    const fields = readFields({
      fields: [
        {
          name: "device",
          type: "RECORD",
          fields: [
            { name: 'the "best"', type: "STRING" },
            { name: "id", type: "INTEGER" },
            { name: "ratio", type: "FLOAT" },
            { name: "seen", type: "TIMESTAMP" },
            { name: "raw", type: "BYTES" },
            { name: "doc", type: "JSON" },
          ],
        },
        { name: "tags", type: "STRING", mode: "REPEATED" },
        {
          name: "items",
          type: "RECORD",
          mode: "REPEATED",
          fields: [{ name: "price", type: "NUMERIC" }],
        },
      ],
    });
    const row = {
      f: [
        {
          v: {
            f: [
              { v: "x\n" },
              { v: "9007199254740993" },
              { v: "NaN" },
              { v: "0" },
              { v: "AQI=" },
              { v: '{"b":null}' },
            ],
          },
        },
        { v: [{ v: "a" }, { v: "" }] },
        { v: [{ v: { f: [{ v: ".50" }] } }, { v: { f: [{ v: null }] } }] },
      ],
    };
    expect(readRow(JSON.stringify(row), fields)).toEqual([
      '{"the \\"best\\"":"x\\n","id":9007199254740993,"ratio":"NaN","seen":"1970-01-01T00:00:00.000Z","raw":"<2 bytes>","doc":{"b":null}}',
      '["a",""]',
      '[{"price":0.50},{"price":null}]',
    ]);
    expect(readRow('{"f":[{"v":null},{"v":[]},{"v":[]}]}', fields)).toEqual([null, "[]", "[]"]);
  });

  it("refuse a cell that is not what its type says, rather than guess", () => {
    const cell = (value: unknown) => JSON.stringify({ f: [{ v: value }] });
    const refused: [string, string][] = [
      ...["twelve", "1.5", "42.0", "1e3", "", " 1", "9223372036854775808", 12].map(
        (value): [string, string] => ["INTEGER", cell(value)],
      ),
      ...["", "0x10", "1,5", "one", 1.5].map((value): [string, string] => ["FLOAT", cell(value)]),
      ["NUMERIC", cell("1/2")],
      ["BIGNUMERIC", cell("NaN")],
      ["BOOLEAN", cell("yes")],
      ["BOOLEAN", cell(true)],
      ["BYTES", cell("not base64!")],
      ["BYTES", cell("AQI")],
      ["DATE", cell("2024-3-1")],
      ["DATE", cell("20240301")],
      ["DATETIME", cell("2024-03-10")],
      ["TIME", cell("half past two")],
      ["TIMESTAMP", cell("1.7100738E9")],
      ["TIMESTAMP", cell("yesterday")],
      ["TIMESTAMP", cell("253402300800000000")],
      ["JSON", cell("{broken")],
      ["STRING", cell(["a"])],
      ["STRING", '{"f":[{}]}'],
      ["STRING", '{"f":[null]}'],
      ["STRING", '{"f":"a"}'],
      ["STRING", "{}"],
      ["STRING", '{"f":[{"v":{"f":[]}}]}'],
      ["STRING", '{"f":[]}'],
      ["STRING", '{"f":[{"v":"a"},{"v":"b"}]}'],
      ["STRING", "[1]"],
      ["STRING", "{"],
    ];
    for (const [type, text] of refused) {
      expect(() => readRow(text, [field({ name: "a", type })]), text).toThrow(UnreadableAnswer);
    }
    const list = field({ name: "a", type: "STRING", mode: "REPEATED" });
    const record = field({
      name: "a",
      type: "RECORD",
      mode: "REPEATED",
      fields: [{ name: "n", type: "INTEGER" }],
    });
    for (const [one, value] of [
      [list, "bad"],
      [list, { v: "a" }],
      [list, ["a"]],
      [list, [{}]],
      [list, undefined],
      [record, undefined],
      [list, [{ v: ["a"] }]],
      [record, [{ v: { f: [] } }]],
      [record, [{ v: { f: [{ v: "1.5" }] } }]],
      [record, [{ v: "1" }]],
    ] as const) {
      expect(() => readRow(cell(value), [one]), JSON.stringify(value)).toThrow(UnreadableAnswer);
    }
    for (const fields of [
      "id",
      [{ type: "STRING" }],
      [{ name: "a" }],
      [{ name: "a", type: "STRING", mode: "SOMETIMES" }],
      [{ name: "a", type: "a type; of its own" }],
      [{ name: "a", type: "RECORD" }],
      [{ name: "a", type: "RECORD", fields: "none" }],
      [{ name: "a", type: "STRING", collation: "und:ci' OR '1" }],
      [{ name: "a", type: "RANGE", rangeElementType: { type: "NUMBERS" } }],
      [["a", "STRING"]],
    ]) {
      expect(() => readFields({ fields }), JSON.stringify(fields)).toThrow(UnreadableAnswer);
    }
  });
});

describe("a statement's values", () => {
  it("are typed by what the compiler knew, and exact numbers by what holds them", () => {
    const types = (value: string | number | boolean, kind?: ParamKind) => {
      const [parameter] = queryParameters([value], [kind]);
      return parameter?.parameterType.type;
    };
    expect(types("a", "text")).toBe("STRING");
    expect(types("Europe/Paris", "zone")).toBe("STRING");
    expect(types(3, "integer")).toBe("INT64");
    expect(types(3, "number")).toBe("FLOAT64");
    expect(types(true, "boolean")).toBe("BOOL");
    expect(types("2024-01-02", "date")).toBe("DATE");
    expect(types("2024-01-02 03:04:05", "local")).toBe("DATETIME");
    expect(types("2024-01-02 03:04:05+00:00", "instant")).toBe("TIMESTAMP");
    expect(types("9223372036854775807", "exact")).toBe("INT64");
    expect(types("-9223372036854775808", "exact")).toBe("INT64");
    expect(types("9223372036854775808", "exact")).toBe("NUMERIC");
    expect(types("0.123456789", "exact")).toBe("NUMERIC");
    expect(types("0.1234567891", "exact")).toBe("BIGNUMERIC");
    expect(types(`1${"0".repeat(29)}`, "exact")).toBe("BIGNUMERIC");
    expect(() => types(`1${"0".repeat(38)}`, "exact")).toThrow(/38 digits/);
    expect(types(1.5)).toBe("FLOAT64");
    expect(types(2)).toBe("INT64");
  });

  it("are written as their type is: a whole number without its point", () => {
    const bound = (digits: string) => {
      const [parameter] = queryParameters([digits], ["exact"]);
      return [parameter?.parameterType.type, parameter?.parameterValue.value];
    };
    for (const [digits, type, value] of [
      ["42.00", "INT64", "42"],
      ["-42.0", "INT64", "-42"],
      ["-0.0", "INT64", "0"],
      ["+7", "INT64", "7"],
      ["007", "INT64", "7"],
      ["9223372036854775807.000", "INT64", "9223372036854775807"],
      ["9223372036854775808.0", "NUMERIC", "9223372036854775808"],
      ["-0.50", "NUMERIC", "-0.5"],
      ["1.00000000000000000001", "BIGNUMERIC", "1.00000000000000000001"],
    ]) {
      expect(bound(digits as string), digits).toEqual([type, value]);
    }
  });

  it("are taken as they are sent, where a whole number with a point would be refused", async () => {
    const connection = await connect();
    const text = "SELECT @p1, @p2, @p3, @p4";
    service.answers(text, numbers(1));
    const ask = async (params: string[], kinds: ParamKind[]) =>
      collect(await connection.run({ kind: "sql", text, params, kinds }, options()), {
        maxRows: 10,
        maxBytes: 1_000_000,
        timeZone: "UTC",
        sourceTimeZone: "UTC",
      });
    const exact: ParamKind[] = ["exact", "exact", "exact", "exact"];
    const taken = await ask(["42.00", "-0.0", "1.50", "1.00000000000000000001"], exact);
    expect(taken.rowCount).toBe(1);
    const wrong = await failure(ask(["42.00", "0", "0", "0"], ["integer", ...exact.slice(1)]));
    expect(wrong.code).toBe("query-failed");
  });

  it("are sent as text, by name, and never missing", () => {
    expect(queryParameters([9007199254740991, "a'b"], ["integer", "text"])).toEqual([
      {
        name: "p1",
        parameterType: { type: "INT64" },
        parameterValue: { value: "9007199254740991" },
      },
      { name: "p2", parameterType: { type: "STRING" }, parameterValue: { value: "a'b" } },
    ]);
    expect(() => queryParameters([null], ["text"])).toThrow(/Write NULL/);
  });
});

describe("a service account's key", () => {
  const refusal = (text: string) => {
    try {
      readServiceAccount(text);
    } catch (error) {
      return error as NoviError;
    }
    throw new Error("Expected the key to be refused.");
  };

  it("is refused in words, without repeating any of it", () => {
    const secret = "very-secret-part";
    const cases: [string, RegExp][] = [
      [`not JSON ${secret}`, /not a service account's key/],
      [JSON.stringify({ type: "authorized_user", refresh_token: secret }), /a person's/],
      [JSON.stringify({ type: "external_account", audience: secret }), /federated/],
      [service.key({ private_key: secret }), /cannot be read/],
      [service.key({ client_email: undefined }), /not a service account's key/],
      [service.key({ universe_domain: "example.goog" }), /sovereign/],
    ];
    for (const [text, message] of cases) {
      const error = refusal(text);
      expect(error.code).toBe("invalid-request");
      expect(error.message).toMatch(message);
      expect(JSON.stringify(error.toBody())).not.toContain(secret);
    }
  });

  it("says its project, which the form may replace", async () => {
    service.projects["other-project"] = {};
    await (await connect()).test();
    await (await connect({ project: "other-project" })).test();
    const projects = started().map((seen) => seen.path.split("/")[4]);
    expect(projects).toEqual(["novi-test", "other-project"]);
  });
});

describe("the connection form", () => {
  it("declares every capability, and renders", () => {
    checkCapabilities(bigqueryDriver());
  });

  it("refuses settings it cannot use, before anything is sent", async () => {
    const cases: [Record<string, string | number>, RegExp][] = [
      [{ key: "" }, /Paste the service account's key/],
      [{ project: "My Project" }, /not a project's id/],
      [{ projects: "fine-project\nnot one" }, /not a project's id/],
      // An address that is not Google's, and hosts of Google's that are not BigQuery's API.
      ...[
        "bigquery.example.com",
        "googleapis.com.evil.com",
        "bigquery.googleapis.com.evil.com",
        "127.0.0.1",
        "googleapis.com",
        "storage.googleapis.com",
        "oauth2.googleapis.com",
        "bigquerystorage.googleapis.com",
        "storage.europe-west3.rep.googleapis.com",
        "bigquery.evil.rep.googleapis.com",
        "bigquery.europe-west3.googleapis.com",
        "storage-xyz.p.googleapis.com",
        "bigquery-xyz.evil.p.googleapis.com",
        "bigquery.googleapis.com/bigquery",
        "bigquery.googleapis.com:8443",
        "user@bigquery.googleapis.com",
      ].map((endpoint): [Record<string, string>, RegExp] => [{ endpoint }, /one of BigQuery's/]),
      [{ location: "the moon" }, /location/],
      [{ dataset: "my sales" }, /not a dataset's name/],
      [{ maxGigabytes: 0 }, /Most|most/],
      [{ maxConnections: 500 }, /Connections at most/],
    ];
    for (const [settings, message] of cases) {
      const error = await failure(connect(settings));
      expect({ settings, code: error.code }).toEqual({ settings, code: "invalid-request" });
      expect(error.message).toMatch(message);
    }
    expect(asked).toEqual([]);
  });
});

describe("signing in", () => {
  it("reads with a token that only reads, and starts and stops a statement with a wider one", async () => {
    const connection = await connect();
    service.projects["novi-test"] = { sales: { tables: {} } };
    for await (const _ of connection.introspect()) expect.unreachable();
    expect(service.to(/^POST \/token$/)).toHaveLength(1);
    service.answers("SELECT slow", { runsFor: Number.POSITIVE_INFINITY });
    await read(connection, "SELECT 1 AS one");
    const stopped = stops();
    await failure(read(connection, "SELECT slow", { timeoutMs: 300, ...stopped }));
    expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
    const claims = (seen: Seen | undefined) => {
      const assertion = new URLSearchParams(seen?.body).get("assertion") ?? "";
      return JSON.parse(
        Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString("utf8"),
      ) as Record<string, unknown>;
    };
    // One of each served every request.
    const [reading, wider, ...more] = service.to(/^POST \/token$/);
    expect(more).toEqual([]);
    expect(claims(reading)).toMatchObject({
      iss: "novi@novi-test.iam.gserviceaccount.com",
      aud: "https://oauth2.googleapis.com/token",
      scope: "https://www.googleapis.com/auth/bigquery.readonly",
    });
    expect(claims(wider).scope).toBe("https://www.googleapis.com/auth/bigquery");
    // The key's text is never sent, only what it signed.
    expect(reading?.body).not.toMatch(/PRIVATE|private/);
    const wide = new Set(
      service.seen.filter((seen) => isStart(seen) || isCancel(seen)).map(carriedBy),
    );
    const narrow = new Set(service.seen.filter((seen) => seen.method === "GET").map(carriedBy));
    expect([wide.size, narrow.size, new Set([...wide, ...narrow]).size]).toEqual([1, 1, 2]);
  });

  it("replaces a token before it ends, and one the service no longer takes", async () => {
    const connection = await connect();
    // Shorter than the time a token is replaced ahead of its end.
    service.tokenLasts = 60;
    await read(connection, "SELECT 1 AS one");
    service.tokenLasts = 3600;
    const asked = () => service.to(/^POST \/token$/).length;
    // A token of each scope, which each request replaced.
    const before = asked();
    await read(connection, "SELECT 1 AS one");
    expect(asked()).toBe(before + 2);
    await read(connection, "SELECT 1 AS one");
    expect(asked()).toBe(before + 2);
    service.forgetTokens();
    expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
    expect(asked()).toBe(before + 4);
  });

  it("keeps a token it replaced a secret until Google stops taking it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const minutes = (count: number) => vi.setSystemTime(Date.now() + count * 60_000);
    const connection = await connect();
    /** The token the last statement carried. */
    const carried = () => carriedBy(started().at(-1));
    await read(connection, "SELECT 1 AS one");
    const first = carried();
    minutes(56);
    await read(connection, "SELECT 1 AS one");
    const second = carried();
    expect([first, second].every((token) => token.startsWith("ya29."))).toBe(true);
    expect(second).not.toBe(first);
    // An answer to a request that still carried the first says it back.
    service.answers("SELECT echo", {
      fails: { reason: "invalidQuery", message: `Said back: ${first} and ${second}` },
    });
    const error = await failure(read(connection, "SELECT echo"));
    const everything = JSON.stringify([error.message, error.toBody(), error.stack]);
    expect(everything).toContain("Said back");
    expect(everything).not.toContain(first);
    expect(everything).not.toContain(second);
  });

  it("holds as secrets the tokens Google may still take, and no others", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const minutes = (count: number) => vi.setSystemTime(Date.now() + count * 60_000);
    let given = 0;
    const tokens = new Tokens(async () => {
      given += 1;
      return { status: 200, body: { access_token: `token-${given}`, expires_in: 3600 } };
    });
    expect(await tokens.token("read")).toBe("token-1");
    minutes(56);
    expect(await tokens.token("read")).toBe("token-2");
    expect(tokens.secrets).toEqual(["token-1", "token-2"]);
    minutes(5);
    expect(tokens.secrets).toEqual(["token-2"]);
    // One it refuses is asked for again, and hidden as long: a request that carried it may be out still.
    await tokens.refused("read", "token-2");
    expect(tokens.secrets).toEqual(["token-2"]);
    expect(await tokens.token("read")).toBe("token-3");
    expect(tokens.secrets).toEqual(["token-2", "token-3"]);
  });

  it("asks once for a token many statements wait for", async () => {
    const connection = await connect({ maxConnections: 8 });
    service.next((seen) => seen.path === "/token", { after: 50, status: 503, body: "busy" });
    await Promise.all(Array.from({ length: 8 }, () => read(connection, "SELECT 1 AS one")));
    // One of each scope, and the first was asked for again.
    expect(service.to(/^POST \/token$/)).toHaveLength(3);
  });

  it("says what is wrong where Google refuses the key, and asks no more", async () => {
    const cases: [object, number, RegExp][] = [
      [
        { error: "invalid_grant", error_description: "Invalid JWT Signature." },
        400,
        /deleted or disabled/,
      ],
      [
        {
          error: "invalid_grant",
          error_description:
            "Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim.",
        },
        400,
        /clock is wrong/,
      ],
      [{ error: "invalid_client" }, 401, /deleted or disabled/],
      [{ error: "something_new" }, 403, /did not sign the service account in/],
    ];
    for (const [body, status, message] of cases) {
      const connection = await connect();
      const before = service.to(/^POST \/token$/).length;
      service.next((seen) => seen.path === "/token", { status, body: JSON.stringify(body) });
      const error = await failure(connection.test());
      expect(error.code).toBe("datasource-unavailable");
      expect(error.message).toMatch(message);
      expect(service.to(/^POST \/token$/)).toHaveLength(before + 1);
    }
    // Nothing went to BigQuery without a token.
    expect(service.seen.every((seen) => seen.host === SIGN_IN)).toBe(true);
  });
});

describe("the hosts it reaches", () => {
  it("are the two the documents name, each looked up and checked", async () => {
    const connection = await connect();
    await connection.test();
    await read(connection, "SELECT 1 AS one");
    expect(new Set(asked)).toEqual(new Set([SIGN_IN, BIGQUERY]));
    expect(new Set(service.seen.map((seen) => seen.host))).toEqual(new Set([SIGN_IN, BIGQUERY]));
  });

  it("are refused where the operator does not name them", async () => {
    for (const [allowed, refused] of [
      [BIGQUERY, SIGN_IN],
      [SIGN_IN, BIGQUERY],
    ] as const) {
      const connection = await connect({}, { allowedHosts: [allowed] });
      const error = await failure(connection.test());
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain(refused);
      expect(error.message).toContain("NOVI_ALLOWED_HOSTS");
    }
    expect(service.seen.every((seen) => seen.host === SIGN_IN)).toBe(true);
    await (await connect({}, { allowedHosts: [".googleapis.com"] })).test();
  });

  it("are not an address that is always refused, wherever a name leads", async () => {
    const connection = await connect(
      {},
      { lookup: async () => [{ address: "169.254.169.254", family: 4 }] },
    );
    expect(await failure(connection.test())).toMatchObject({ code: "forbidden" });
    expect(service.seen).toEqual([]);
  });

  it("are a region's or a private one where the form says so", async () => {
    for (const endpoint of [
      "bigquery.europe-west3.rep.googleapis.com",
      "bigquery.northamerica-northeast1.rep.googleapis.com",
      "bigquery-xyz1.p.googleapis.com",
    ]) {
      asked = [];
      await (await connect({ endpoint })).test();
      expect(new Set(asked)).toEqual(new Set([SIGN_IN, endpoint]));
    }
  });

  it("are not the one a key names for its tokens", async () => {
    for (const token_uri of [
      "https://storage.googleapis.com/a-path?x=1",
      "https://accounts.google.com/o/oauth2/token",
      "https://169.254.169.254/token",
      "http://oauth2.googleapis.com/token",
      "https://oauth2.googleapis.com.evil.com/token",
      "not an address",
      undefined,
    ]) {
      asked = [];
      service.seen.length = 0;
      const connection = await connect({ key: service.key({ token_uri }) });
      // The stand-in takes a signed request for its own address alone.
      await connection.test();
      expect(new Set(asked)).toEqual(new Set([SIGN_IN, BIGQUERY]));
      // One for each of the two scopes a test asks with.
      const signed = service.seen.filter((seen) => seen.body.includes("assertion="));
      expect(signed.map(whole)).toEqual([`${SIGN_IN}/token`, `${SIGN_IN}/token`]);
    }
  });

  it("are not another that an answer sends it to", async () => {
    const connection = await connect();
    service.next((seen) => seen.host === BIGQUERY, {
      status: 302,
      headers: { location: "https://elsewhere.example.com/" },
    });
    const error = await failure(read(connection, "SELECT 1 AS one"));
    expect(error.code).toBe("datasource-unavailable");
    expect(error.message).toMatch(/does not follow/);
    expect(asked).not.toContain("elsewhere.example.com");
  });
});

describe("a statement", () => {
  it("is sent whole: its values typed, its zone, its limits, and its label", async () => {
    const connection = await connect({ maxGigabytes: 2, location: "EU" });
    const text = "SELECT total FROM `sales`.`orders` WHERE `status` = @p1 AND `total` > @p2";
    service.answers(text, numbers(1));
    const handle = await connection.run(
      { kind: "sql", text, params: ["it's", "10.5"], kinds: ["text", "exact"] },
      options({ runId: "0193A000-Run", timeoutMs: 10_000, maxRows: 500 }),
    );
    await collect(handle, {
      maxRows: 500,
      maxBytes: 1_000_000,
      timeZone: "UTC",
      sourceTimeZone: "UTC",
    });
    const [sent] = started();
    const { jobReference, configuration } = jobIn(sent);
    const { jobTimeoutMs, ...rest } = configuration ?? {};
    // A name of Novi's own, before BigQuery has answered anything.
    expect(jobReference).toEqual({
      projectId: "novi-test",
      jobId: expect.stringMatching(/^novi_[0-9a-f]{32}$/),
      location: "EU",
    });
    expect(handle.engineId).toBe(jobReference?.jobId);
    expect(rest).toEqual({
      labels: { "novi-run": "0193a000-run" },
      query: {
        query: text,
        useLegacySql: false,
        parameterMode: "NAMED",
        queryParameters: [
          { name: "p1", parameterType: { type: "STRING" }, parameterValue: { value: "it's" } },
          { name: "p2", parameterType: { type: "NUMERIC" }, parameterValue: { value: "10.5" } },
        ],
        connectionProperties: [{ key: "time_zone", value: "UTC" }],
        maximumBytesBilled: String(2 * 2 ** 30),
      },
    });
    // A little above the run's own.
    expect(Number(jobTimeoutMs)).toBeGreaterThan(10_000);
    expect(Number(jobTimeoutMs)).toBeLessThanOrEqual(12_000);
    const [asked] = service.seen.filter(isPage);
    expect(asked?.path.endsWith(`/${handle.engineId}`)).toBe(true);
    expect(asked?.query).toMatchObject({
      location: "EU",
      maxResults: "500",
      "formatOptions.useInt64Timestamp": "true",
    });
  });

  it("finds a table named without a dataset where the form says", async () => {
    const sent = async (settings: Record<string, string>) => {
      await read(await connect(settings), "SELECT 1 AS one");
      return jobIn(started().at(-1)).configuration?.query?.defaultDataset;
    };
    expect(await sent({})).toBeUndefined();
    expect(await sent({ dataset: "sales" })).toEqual({
      projectId: "novi-test",
      datasetId: "sales",
    });
    expect(await sent({ dataset: "example.com:shared.sales" })).toEqual({
      projectId: "example.com:shared",
      datasetId: "sales",
    });
  });

  it("may read no more than the smaller of the form's limit and the run's", async () => {
    const connection = await connect({ maxGigabytes: 1 });
    const billed = async (maxReadBytes?: number) => {
      await read(connection, "SELECT 1 AS one", { maxReadBytes });
      return jobIn(started().at(-1)).configuration?.query?.maximumBytesBilled;
    };
    expect(await billed()).toBe(String(2 ** 30));
    expect(await billed(20_000_000)).toBe("20000000");
    expect(await billed(2 ** 40)).toBe(String(2 ** 30));
    service.answers("SELECT wide", { ...numbers(1), bytesBilled: 3 * 2 ** 40 });
    const error = await failure(read(connection, "SELECT wide"));
    expect(error.code).toBe("query-failed");
    expect(error.message).toMatch(
      /^BigQuery estimates that this question reads up to 3 TB, and one statement may read 1 GB here\./,
    );
    expect(error.details).toMatchObject({
      exhausted: true,
      databaseCode: "bytesBilledLimitExceeded",
    });
  });

  it("is one that reads, and the only one", async () => {
    const connection = await connect();
    const refused = [
      "",
      "SELECT 1; SELECT 2",
      "SELECT 1; DROP TABLE t",
      "INSERT INTO t VALUES (1)",
      "UPDATE t SET a = 1 WHERE TRUE",
      "DELETE FROM t WHERE TRUE",
      "MERGE t USING s ON FALSE WHEN NOT MATCHED THEN INSERT ROW",
      "CREATE TABLE t (a INT64)",
      "DROP TABLE t",
      "TRUNCATE TABLE t",
      "EXPORT DATA OPTIONS (uri = 'gs://b/*') AS SELECT 1",
      "LOAD DATA INTO t FROM FILES (format = 'CSV', uris = ['gs://b/f'])",
      "GRANT `roles/bigquery.dataViewer` ON TABLE t TO 'user:a@example.com'",
      "CALL p()",
      "DECLARE x INT64",
      "BEGIN SELECT 1; END",
      "EXECUTE IMMEDIATE 'DROP TABLE t'",
      "ASSERT TRUE",
      "SET @@time_zone = 'Asia/Tokyo'",
      "FROM t |> INSERT INTO s",
      "FROM t |> CREATE TABLE s",
      "SELECT 1 |> EXPORT DATA OPTIONS (uri = 'gs://b/*')",
      "SELECT 'open",
      'SELECT """open""',
      // Two statements, though as strings of one quote the text would hold one.
      "SELECT '''a'b'''; DROP TABLE t --'",
    ];
    for (const text of refused) {
      const error = await failure(read(connection, text));
      expect({ text, code: error.code }).toEqual({ text, code: "invalid-query" });
    }
    expect(service.seen).toEqual([]);
    const taken = [
      "SELECT 'a; DROP TABLE t'",
      'SELECT """a "quoted"; DROP TABLE t"""',
      "SELECT '''it's; DROP TABLE t'''",
      "# a comment; DELETE\nSELECT 1",
      "(SELECT 1) UNION ALL (SELECT 2)",
      "WITH a AS (SELECT 1) SELECT * FROM a",
      "WITH a AS (SELECT 1 AS n) FROM a |> WHERE n > 0",
      "FROM t |> AGGREGATE COUNT(*) AS n GROUP BY a",
      "SELECT `insert`, `create` FROM t WHERE a > 1",
      "SELECT 1;",
    ];
    for (const text of taken) {
      service.answers(text, numbers(1));
      expect((await read(connection, text)).rows, text).toEqual([["1"]]);
    }
  });

  it("is asked about first where its quotes and comments are all that make it one that reads", async () => {
    const connection = await connect();
    const planned = async (text: string, statementType?: string) => {
      service.seen.length = 0;
      service.answers(text, { ...numbers(1), ...(statementType && { statementType }) });
      const outcome = await read(connection, text).then(
        ({ rows }) => rows.length,
        (error: NoviError) => error.code,
      );
      return [service.seen.filter(isPlan).length, started().length, outcome];
    };
    for (const text of [
      "SELECT 'a; DROP TABLE t'",
      "/* a comment */ SELECT 1",
      "SELECT 1 -- ; DROP TABLE t",
      "FROM t |> WHERE TRUE",
      "WITH a AS (SELECT 1 AS n) FROM a |> SELECT n",
    ]) {
      expect({ text, seen: await planned(text) }).toEqual({ text, seen: [1, 1, 1] });
      // BigQuery reads it otherwise than Novi does: nothing of it runs.
      expect({ text, seen: await planned(text, "SCRIPT") }).toEqual({
        text,
        seen: [1, 0, "invalid-query"],
      });
    }
    for (const text of ["SELECT 1", " (select 1)", "WITH a AS (SELECT 1) SELECT * FROM a;\n"]) {
      expect({ text, seen: await planned(text) }).toEqual({ text, seen: [0, 1, 1] });
    }
  });

  it("takes from its dialect a zone, and nothing it does not know", async () => {
    const connection = await connect({}, { session: { settings: { time_zone: "UTC", other: 1 } } });
    for (const work of [() => connection.test(), () => read(connection, "SELECT 1 AS one")]) {
      expect(await failure(work())).toMatchObject({ code: "unsupported" });
    }
    expect(service.seen).toEqual([]);
  });

  it("is described by a plan that reads nothing", async () => {
    const connection = await connect();
    const text = "SELECT region, SUM(total) FROM sales.orders GROUP BY region";
    service.answers(text, {
      schema: [
        { name: "region", type: "STRING" },
        { name: "f0_", type: "NUMERIC" },
      ],
    });
    const handle = await connection.run(
      { kind: "sql", text, params: [], kinds: [], describeOnly: true },
      options(),
    );
    expect(handle.columns).toEqual([
      { name: "region", databaseType: "STRING", baseType: "string" },
      { name: "f0_", databaseType: "NUMERIC", baseType: "decimal" },
    ]);
    const batches = handle.batches[Symbol.asyncIterator]();
    expect(await batches.next()).toEqual({ done: true, value: { complete: true } });
    expect(started()).toEqual([]);
    expect(service.jobs).toEqual([]);
    const [plan] = service.seen.filter(isPlan);
    // Whole, though nothing is made by it: the reference asks for both parts of a job's name.
    expect(jobIn(plan)).toEqual({
      jobReference: { projectId: "novi-test", jobId: expect.stringMatching(/^novi_/) },
      configuration: {
        dryRun: true,
        query: {
          query: text,
          useLegacySql: false,
          connectionProperties: [{ key: "time_zone", value: "UTC" }],
        },
      },
    });
    service.answers("SELECT CALLED", { statementType: "CREATE_TABLE_AS_SELECT" });
    const error = await failure(
      connection.run(
        { kind: "sql", text: "SELECT CALLED", params: [], kinds: [], describeOnly: true },
        options(),
      ),
    );
    expect(error).toMatchObject({ code: "invalid-query" });
    expect(error.message).toMatch(/^This statement would change/);
  });
});

describe("a statement's rows", () => {
  it("arrive page by page, all of them, once", async () => {
    const connection = await connect();
    service.answers("SELECT n", numbers(5000));
    const { rows, sizes, end } = await read(connection, "SELECT n");
    expect(rows).toHaveLength(5000);
    expect(rows.every(([n], index) => n === String(index + 1))).toBe(true);
    expect(end).toEqual({ complete: true });
    // The first, and four asked for by the token before each, as it was given.
    const tokens = service.seen.filter(isPage).map((seen) => seen.query.pageToken);
    expect(tokens).toHaveLength(5);
    expect(tokens[0]).toBeUndefined();
    expect(new Set(tokens).size).toBe(5);
    // Rows in hand are not kept back for the next page.
    expect(sizes).toEqual([1000, 1000, 1000, 1000, 1000]);
  });

  it("are none where there are none, with their columns", async () => {
    const connection = await connect();
    service.answers("SELECT none", numbers(0));
    const { rows, end, handle } = await read(connection, "SELECT none");
    expect(rows).toEqual([]);
    expect(end).toEqual({ complete: true });
    expect(handle.columns).toEqual([{ name: "n", databaseType: "INT64", baseType: "integer" }]);
  });

  it("are asked for no further than the run's limit, and said to be cut only where there are more", async () => {
    const connection = await connect();
    service.answers("SELECT n", numbers(2500));
    const cases: [number, number, RunEnd, number][] = [
      [100, 100, { complete: false, cut: "rows" }, 1],
      [1500, 1500, { complete: false, cut: "rows" }, 2],
      [2500, 2500, { complete: true }, 3],
      [9000, 2500, { complete: true }, 3],
    ];
    for (const [maxRows, count, end, pages] of cases) {
      const before = service.to(/^GET .*\/queries\//).length;
      const got = await read(connection, "SELECT n", { maxRows });
      expect({ maxRows, count: got.rows.length, end: got.end }).toEqual({ maxRows, count, end });
      const asked = service.to(/^GET .*\/queries\//).slice(before);
      expect(asked).toHaveLength(pages);
      // What is left of the limit, and not the limit again.
      if (maxRows === 1500) expect(asked[1]?.query.maxResults).toBe("500");
    }
  });

  it("are refused where they come before whose they are, however few, and asked for once", async () => {
    service.rowsFirst = true;
    const connection = await connect();
    service.answers("SELECT n", numbers(3));
    expect(await failure(read(connection, "SELECT n"))).toMatchObject({
      code: "datasource-unavailable",
    });
    expect(service.seen.filter(isPage)).toHaveLength(1);
  });

  it("are not taken for all of them where some are missing", async () => {
    const connection = await connect();
    service.answers("SELECT n", { ...numbers(3), totalRows: 4 });
    const error = await failure(read(connection, "SELECT n"));
    expect(error.code).toBe("query-failed");
    expect(error.message).toMatch(/before its end/);
  });

  it("end with an error where an answer is cut short or cannot be read", async () => {
    const connection = await connect();
    service.answers("SELECT n", numbers(2000));
    const wrong = [
      { close: 5000 },
      { close: true as const },
      { body: "<html>Sign in to the proxy</html>" },
      { body: '{"jobComplete":true}' },
      {
        body: '{"schema":{"fields":[{"name":"n","type":"INTEGER"}]},"jobReference":{"jobId":"j"},"rows":[{"f":[{"v":"1"}]},',
      },
      { body: "" },
    ];
    for (const what of wrong) {
      // A lost connection is tried again; each of its tries is lost.
      service.next(isPage, what, what.close === true ? 4 : 1);
      const error = await failure(read(connection, "SELECT n"));
      expect({ what, code: error.code }).toEqual({
        what,
        code: expect.stringMatching(/^(datasource-unavailable|query-failed)$/),
      });
    }
    // The connection serves the next as if nothing had been.
    expect((await read(connection, "SELECT n")).rows).toHaveLength(2000);
  }, 30_000);

  it("end with an error where a mark between two parts is missing, or a value ends early", async () => {
    const connection = await connect({ location: "US" });
    service.answers("SELECT n", numbers(1500));
    service.projects["novi-test"] = {
      sales: { tables: { orders: { schema: [{ name: "id", type: "INTEGER" }] } } },
    };
    const isLater = (seen: Seen) => isPage(seen) && seen.query.pageToken !== undefined;
    const isList = (seen: Seen) => seen.path.endsWith("/datasets");
    const without = (mark: string, changed: string) => (text: string) => {
      expect(text).toContain(mark);
      return text.replace(mark, changed);
    };
    const wrong: [(seen: Seen) => boolean, (text: string) => string][] = [
      ...[isPage, isLater].flatMap((page): (typeof wrong)[number][] => [
        [page, without(',"jobReference"', '"jobReference"')],
        [page, without(',"rows"', '"rows"')],
        [page, without('},{"f"', '}{"f"')],
        [page, without('],"totalBytesProcessed"', ']"totalBytesProcessed"')],
        [page, without('"cacheHit":false', '"cacheHit":')],
        [page, without('"cacheHit":false', '"cacheHit":fal')],
        [page, without('"cacheHit":false', '"error":"denied" "cacheHit":false')],
        [page, (text) => text.slice(0, -1)],
        [page, (text) => `${text}{}`],
        // Within its last row, and within the value of it.
        [page, (text) => text.slice(0, text.lastIndexOf('"}]}'))],
        [page, (text) => text.slice(0, text.lastIndexOf("}]}"))],
      ]),
      [isStart, without(',"jobReference"', '"jobReference"')],
      [isStart, (text) => text.slice(0, -1)],
    ];
    for (const [asked, rewrite] of wrong) {
      service.next(asked, { rewrite });
      const error = await failure(read(connection, "SELECT n"));
      expect({ rewrite: String(rewrite), code: error.code }).toEqual({
        rewrite: String(rewrite),
        code: "datasource-unavailable",
      });
    }
    for (const rewrite of [
      without(',"datasets"', '"datasets"'),
      (text: string) => text.slice(0, -1),
    ]) {
      service.next(isList, { rewrite });
      const listing = async () => {
        for await (const _ of connection.introspect()) {
          // Read everything.
        }
      };
      expect(await failure(listing())).toMatchObject({ code: "datasource-unavailable" });
    }
    expect((await read(connection, "SELECT n")).rows).toHaveLength(1500);
  }, 60_000);

  it("are not read out of an answer that holds an error, whatever its form", async () => {
    const connection = await connect({ location: "US" });
    service.answers("SELECT n", numbers(3));
    const errors: JsonObject[] = [
      { error: "denied" },
      { error: 403 },
      { error: false },
      { error: [] },
      { error: { code: 403, message: "Denied" } },
    ];
    for (const asked of [isStart, isPage, isPlan]) {
      for (const error of errors) {
        const asBefore = service.alters((body, seen) => {
          if (asked(seen)) Object.assign(body, error);
        });
        const describeOnly = asked === isPlan;
        const work = connection.run(
          { kind: "sql", text: "SELECT n", params: [], kinds: [], describeOnly },
          options(),
        );
        // It comes before the rows, or after them, where they had begun.
        const refused = await failure(
          work.then(async ({ batches }) => {
            for await (const _ of batches) {
              // Read everything.
            }
          }),
        );
        expect({ error, code: refused.code }).toEqual({ error, code: "datasource-unavailable" });
        asBefore();
      }
    }
    // None, and one that is null, are the same.
    const nothing = service.alters((body) => {
      body.error = null;
    });
    expect((await read(connection, "SELECT n")).rows).toHaveLength(3);
    nothing();
  });

  it("end with an error where an answer stops coming, and give up the statement's place", async () => {
    // One place, so what comes after shows that it was given up.
    const connection = await connect({ maxConnections: 1 });
    service.answers("SELECT n", numbers(2000));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    // A page stops before it says anything, or within its rows: the first, or one after it.
    const isSecond = (seen: Seen) => isPage(seen) && seen.query.pageToken !== undefined;
    for (const [stalls, stall] of [
      [isPage, 20],
      [isPage, 5000],
      [isSecond, 5000],
    ] as const) {
      service.next(stalls, { stall });
      let ended = false;
      const reading = failure(read(connection, "SELECT n", { timeoutMs: 3_600_000 })).finally(
        () => {
          ended = true;
        },
      );
      await eventually(() => service.seen.some((seen) => stalls(seen) && !seen.closed));
      // What was sent arrives.
      await new Promise((resolve) => setTimeout(resolve, 100));
      await vi.advanceTimersByTimeAsync(50_000);
      expect(ended).toBe(false);
      // A minute from the last byte, wherever this clock was when it came; an hour is the run's own limit.
      for (let waited = 0; !ended && waited < 5; waited++) {
        await vi.advanceTimersByTimeAsync(30_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(ended).toBe(true);
      const error = await reading;
      expect(error.code).toBe("datasource-unavailable");
      expect(error.message).toMatch(/stopped partway/);
      await eventually(() => service.seen.some((seen) => stalls(seen) && seen.closed));
      expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
      service.seen.length = 0;
    }
  }, 30_000);

  it("hold a value larger than a run may read as its size, and end there", async () => {
    const connection = await connect();
    service.answers("SELECT text", {
      schema: [{ name: "t", type: "STRING" }],
      rows: [["small"], ["x".repeat(50_000)], ["never"]],
    });
    const { rows, end } = await read(connection, "SELECT text", { maxBytes: 10_000 });
    expect(rows).toEqual([["small"], [{ oversize: 50_003 }]]);
    expect(end).toEqual({ complete: false, cut: "bytes" });
    // One past even that is not taken in.
    service.answers("SELECT huge", {
      schema: [{ name: "t", type: "STRING" }],
      rows: [["x".repeat(5_000_000)]],
    });
    const huge = await read(connection, "SELECT huge", { maxBytes: 10_000 });
    expect(huge.rows).toEqual([]);
    expect(huge.end).toEqual({ complete: false, cut: "bytes" });
  });
});

describe("every page of a result", () => {
  /** Reads 2,500 rows in pages of a thousand, the `nth` page asked for changed on its way. */
  const changed = async (nth: number, change: (body: JsonObject) => void) => {
    const connection = await connect({ location: "EU" });
    service.answers("SELECT n", numbers(2500));
    let asked = 0;
    const asBefore = service.alters((body, seen) => {
      if (isPage(seen) && asked++ === nth) change(body);
    });
    const outcome = await read(connection, "SELECT n").then(
      ({ rows, end }) => ({ rows: rows.length, end }),
      (error: NoviError) => error.code,
    );
    asBefore();
    return outcome;
  };
  const reference = (more: JsonObject) => (body: JsonObject) => {
    body.jobReference = { ...(body.jobReference as JsonObject), ...more };
  };
  const refused = /^(?:datasource-unavailable|query-failed)$/;

  it("is of the run's own job, with the columns and the count of the first", async () => {
    const changes: Record<string, (body: JsonObject) => void> = {
      "another job": reference({ jobId: "another" }),
      "another project": reference({ projectId: "different-project" }),
      "another location": reference({ location: "US" }),
      "no job": (body) => delete body.jobReference,
      "a job that is no name": (body) => {
        body.jobReference = "job";
      },
      "another type": (body) => {
        body.schema = { fields: [{ name: "n", type: "STRING" }] };
      },
      "another column": (body) => {
        body.schema = { fields: [{ name: "changed", type: "INTEGER" }] };
      },
      "columns that are none": (body) => {
        body.schema = { fields: "none" };
      },
      "more rows in all": (body) => {
        body.totalRows = "2501";
      },
      "fewer rows in all": (body) => {
        body.totalRows = "1";
      },
      "no count": (body) => delete body.totalRows,
      "a count that is none": (body) => {
        body.totalRows = "many";
      },
      "a job that still runs": (body) => {
        body.jobComplete = false;
      },
      "an end that is none": (body) => {
        body.jobComplete = "true";
      },
      "a column more": (body) => {
        const { fields } = body.schema as { fields: JsonObject[] };
        body.schema = { fields: [...fields, { name: "more", type: "INTEGER" }] };
      },
      "warnings that are text": (body) => {
        body.errors = "none";
      },
      "warnings that are none": (body) => {
        body.errors = ["a warning"];
      },
      "rows that are none": (body) => {
        body.rows = "none";
      },
      "a row too few": (body) => {
        body.rows = (body.rows as JsonObject[]).slice(1);
      },
      "a cell of another type": (body) => {
        body.rows = [{ f: [{ v: "1.5" }] }, ...(body.rows as JsonObject[]).slice(1)];
      },
    };
    for (const [name, change] of Object.entries(changes)) {
      for (const page of [0, 1, 2]) {
        const outcome = await changed(page, change);
        expect({ name, page, outcome }).toEqual({
          name,
          page,
          outcome: expect.stringMatching(refused),
        });
      }
    }
    const warned = (body: JsonObject) => {
      body.errors = [{ reason: "invalid", message: "A warning, and rows all the same." }];
    };
    expect(await changed(0, warned)).toEqual({ rows: 2500, end: { complete: true } });
    // Whatever a page called its job, no other is asked to stop.
    const own = new Set(service.jobs);
    for (const { path, query } of service.seen.filter(isCancel)) {
      expect(path).toMatch(/^\/bigquery\/v2\/projects\/novi-test\/jobs\/novi_/);
      expect(own.has(path.split("/").at(-2) ?? "")).toBe(true);
      expect(query.location).toBe("EU");
    }
  }, 120_000);

  it("gives no row before its own answer said whose it is, and under which columns", async () => {
    const connection = await connect({ location: "EU" });
    // Pages of more rows than are handed over at once, so that none waits for its page's end.
    service.rowsPerPage = 4000;
    service.answers("SELECT n", numbers(9000));
    const others: Record<string, (body: JsonObject) => void> = {
      job: reference({ jobId: "another" }),
      columns: (body) => {
        body.schema = { fields: [{ name: "changed", type: "INTEGER" }] };
      },
    };
    // What says so comes before the rows, or after them: whichever of the two is wrong, or neither.
    for (const early of [["schema", "jobReference"], ["schema"], ["jobReference"], []]) {
      const late = early.length < 2 ? { nothing: () => undefined } : {};
      for (const [name, change] of Object.entries({ ...others, ...late })) {
        service.seen.length = 0;
        service.next((seen) => isPage(seen) && seen.query.pageToken !== undefined, {
          rewrite: (text) => {
            const body = JSON.parse(text) as JsonObject;
            change(body);
            const { rows, ...rest } = body;
            const before = Object.fromEntries(early.map((member) => [member, rest[member]]));
            return JSON.stringify({ ...before, rows, ...rest });
          },
        });
        const handle = await connection.run(
          { kind: "sql", text: "SELECT n", params: [], kinds: [] },
          options(),
        );
        let rows = 0;
        const reading = async () => {
          for await (const batch of handle.batches) rows += batch.length;
        };
        const { code } = await failure(reading());
        expect({ early, name, code, rows }).toEqual({
          early,
          name,
          code: "datasource-unavailable",
          rows: 4000,
        });
        // An answer that is refused is not asked for again.
        expect(service.seen.filter(isPage)).toHaveLength(2);
      }
    }
  });

  it("is of the statement asked about, or nothing of it is read, counted, or taken as its end", async () => {
    const other = { projectId: "novi-test", jobId: "another", location: "EU" };
    const schema = { fields: [{ name: "n", type: "INTEGER" }] };
    const rows = [{ f: [{ v: "7" }] }];
    const said = { kind: "k", totalRows: "1", totalBytesProcessed: "5", jobComplete: true };
    const wrong: JsonObject[] = [
      { ...said, jobReference: other, schema, rows },
      { ...said, rows, jobReference: other, schema },
      { ...said, jobReference: other, schema, totalRows: "0" },
      { ...said, schema, rows },
      // It has rows of a statement that it says still runs, before them or after.
      { ...said, jobReference: "own", schema, rows, jobComplete: false },
      { kind: "k", jobReference: "own", schema, rows, totalRows: "1", jobComplete: false },
    ];
    service.answers("SELECT slow", { runsFor: Number.POSITIVE_INFINITY, bytesProcessed: 9 });
    for (const body of wrong) {
      const connection = await connect({ location: "EU" });
      service.seen.length = 0;
      const own = () => ({ ...other, jobId: jobIn(started()[0]).jobReference?.jobId ?? "" });
      service.next(isPage, {
        rewrite: () =>
          JSON.stringify({
            ...body,
            ...(body.jobReference === "own" ? { jobReference: own() } : {}),
          }),
      });
      const reads: RunRead[] = [];
      const stopped = stops();
      const handed: DriverValue[][] = [];
      const work = connection
        .run(
          { kind: "sql", text: "SELECT slow", params: [], kinds: [] },
          options({ reportRead: (one) => reads.push(one), ...stopped }),
        )
        .then(async ({ batches }) => {
          for await (const batch of batches) handed.push(...batch);
        });
      expect(await failure(work)).toMatchObject({ code: "datasource-unavailable" });
      expect(handed).toEqual([]);
      // It runs on until it is stopped, which its own end confirms, and its own count is the one told.
      expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
      expect(service.seen.filter(isCancel)).toHaveLength(1);
      expect(service.runs(own().jobId)).toBe(false);
      expect(reads.map(({ bytes }) => bytes)).toEqual([9]);
    }
  });

  it("is named by a token of its own, and asked for once", async () => {
    let first: JsonObject[string];
    const outcome = await changed(-1, () => undefined);
    expect(outcome).toEqual({ rows: 2500, end: { complete: true } });
    for (const page of [1, 2]) {
      service.seen.length = 0;
      const asBefore = service.alters((body, seen) => {
        if (!isPage(seen)) return;
        const number = service.seen.filter(isPage).length - 1;
        if (number === 0) first = body.pageToken;
        if (number === page) body.pageToken = first;
      });
      expect(await changed(-1, () => undefined)).toMatch(refused);
      expect(service.seen.filter(isPage)).toHaveLength(page + 1);
      asBefore();
    }
  });

  it("is followed by no more than Novi follows, whatever each is named", async () => {
    const tokens = new PageTokens(3);
    expect(["a", "b", "c"].map((token) => tokens.take(token))).toEqual(["a", "b", "c"]);
    expect(() => tokens.take("a")).toThrow(/names itself, or one before it/);
    expect(() => tokens.take("d")).toThrow(/more pages than Novi follows/);
    expect(() => new PageTokens().take("x".repeat(8193))).toThrow(UnreadableAnswer);
    expect(new PageTokens().take("x".repeat(8192))).toHaveLength(8192);
    const long = (body: JsonObject) => {
      body.pageToken = "x".repeat(1_000_000);
    };
    expect(await changed(0, long)).toMatch(refused);
  });

  it("holds no more than one says there are, and no fewer", async () => {
    const connection = await connect();
    // Those there were to be are read, and none of the rest, however many come.
    service.rowsPerPage = 9000;
    service.answers("SELECT many", { ...numbers(9000), totalRows: 2100 });
    const { batches } = await connection.run(
      { kind: "sql", text: "SELECT many", params: [], kinds: [] },
      options(),
    );
    let rows = 0;
    const reading = async () => {
      for await (const batch of batches) rows += batch.length;
    };
    expect((await failure(reading())).code).toMatch(refused);
    expect(rows).toBe(2000);
    for (const totalRows of [0, 2, 999]) {
      service.answers("SELECT three", { ...numbers(3), totalRows });
      expect((await failure(read(connection, "SELECT three"))).code).toMatch(refused);
    }
  });
});

describe("a page of rows", () => {
  const answer =
    '{ "kind": "k", "schema": {"rows": [1], "fields": []}, "note": "\\"rows\\": [", "rows" : [ {"f":[{"v":"a]}"}]} , {"f":[{"v":"b\\"}"}]},\n{"f":[{"v":null}]} ], "pageToken": "next", "jobComplete": true }\r\n';
  const inPieces = (text: string, size: number) => {
    const bytes = Buffer.from(text);
    const pieces: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += size) pieces.push(bytes.subarray(at, at + size));
    return Readable.from(pieces);
  };

  it("is read the same however it is cut on its way", async () => {
    for (const size of [1, 2, 3, 7, 64, 10_000]) {
      const page = new Page(inPieces(answer, size), []);
      const head = await page.head();
      expect(page.hasRows).toBe(true);
      expect(head).toMatchObject({ kind: "k", note: '"rows": [', rows: [] });
      const rows: unknown[] = [];
      for (let row = await page.row(1000); row !== null; row = await page.row(1000)) {
        rows.push(JSON.parse(String(row)));
      }
      expect(rows).toEqual([{ f: [{ v: "a]}" }] }, { f: [{ v: 'b"}' }] }, { f: [{ v: null }] }]);
      expect(await page.rest()).toMatchObject({ pageToken: "next", jobComplete: true, rows: [] });
      expect(page.held).toBe(0);
    }
  });

  it("does not build a row of more than it may", async () => {
    const page = new Page(inPieces(`{"rows":[{"f":[{"v":"${"x".repeat(1000)}"}]}]}`, 100), []);
    await page.head();
    expect(await page.row(500)).toBe(TOO_LONG);
    expect(page.held).toBe(0);
  });

  it("is refused where it is not one", async () => {
    for (const text of [
      "",
      "[]",
      "null",
      '{"rows":[1]}',
      '{"rows":[{}',
      '{"rows":[{}{}]}',
      '{"rows":[{},]}',
      '{"rows":[,{}]}',
      '{"rows":[{},,{}]}',
      '{"rows":[{}],,"a":1}',
      '{"rows":[{}]"a":1}',
      '{"a":1"rows":[{}]}',
      '{"rows":[{}],"a":}',
      '{"rows":[{}],"a":[1}',
      '{"rows":[{}],"a":"b}',
      '{"rows":[{}],"a" 1}',
      '{"rows":[{"f":[{"v":"1"}',
      '{"rows":[{"f":[{"v":"1',
      '{"rows":[{}],"rows":[{}]}',
      '{"a":1',
      '{"a":1} x',
      "<html>",
    ]) {
      const whole = async () => {
        const page = new Page(inPieces(text, 4), []);
        await page.head();
        while ((await page.row(1000)) !== null) {
          // Read everything.
        }
        await page.rest();
      };
      await expect(whole(), text).rejects.toBeInstanceOf(UnreadableAnswer);
    }
  });
});

describe("a statement that takes a while", () => {
  it("is asked after now and then, and holds no request open meanwhile", async () => {
    const connection = await connect();
    service.answers("SELECT later", { ...numbers(3), runsFor: 1200 });
    const { rows } = await read(connection, "SELECT later");
    expect(rows).toHaveLength(3);
    const polls = service.to(/^GET .*\/queries\//);
    expect(polls.length).toBeGreaterThanOrEqual(2);
    expect(polls.length).toBeLessThanOrEqual(6);
    for (const [index, poll] of polls.entries()) {
      expect(poll.query).toMatchObject({ timeoutMs: index === 0 ? "1000" : "0", location: "US" });
    }
    expect(service.mostAtOnce).toBe(1);
  });

  it("is asked after in the location it ran in", async () => {
    service.location = "europe-west3";
    const connection = await connect();
    service.answers("SELECT later", { ...numbers(1500), runsFor: 100 });
    expect((await read(connection, "SELECT later")).rows).toHaveLength(1500);
  });

  it("fails in its own words when it fails, and is not stopped then", async () => {
    const connection = await connect();
    service.answers("SELECT 1/0", {
      runsFor: 300,
      fails: { reason: "invalidQuery", message: "division by zero: 1 / 0" },
      bytesProcessed: 700,
      bytesBilled: 0,
    });
    const stopped = stops();
    const reads: RunRead[] = [];
    const error = await failure(
      read(connection, "SELECT 1/0", { ...stopped, reportRead: (one) => reads.push(one) }),
    );
    expect(error.code).toBe("query-failed");
    expect(error.details).toMatchObject({ databaseMessage: "division by zero: 1 / 0" });
    expect(stopped.sent).toEqual([]);
    expect(service.to(/\/cancel$/)).toEqual([]);
    // Known by the time the failure is.
    expect(reads).toEqual([{ rows: null, bytes: 700, billedBytes: 0, final: true }]);
  });
});

describe("stopping a statement", () => {
  const forever: Answer = { runsFor: Number.POSITIVE_INFINITY, bytesProcessed: 9, bytesBilled: 10 };

  it("is confirmed by the job's own end, before its columns arrive", async () => {
    const connection = await connect();
    service.answers("SELECT slow", forever);
    service.cancelTakes = 300;
    const controller = new AbortController();
    const stopped = stops();
    const reads: RunRead[] = [];
    const work = failure(
      read(connection, "SELECT slow", {
        signal: controller.signal,
        reportRead: (one) => reads.push(one),
        ...stopped,
      }),
    );
    await eventually(() => service.to(/^GET .*\/queries\//).length > 0);
    const at = Date.now();
    controller.abort();
    expect(await work).toMatchObject({ code: "query-cancelled" });
    // Answered at once, and accounted for until it is done.
    expect(Date.now() - at).toBeLessThan(200);
    expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
    expect(Date.now() - at).toBeGreaterThanOrEqual(290);
    expect(service.to(/\/cancel$/)).toHaveLength(1);
    expect(reads).toEqual([{ rows: null, bytes: 9, billedBytes: 10, final: true }]);
    expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
  });

  it("waits for its job to be there, where it is stopped before that", async () => {
    const connection = await connect();
    service.answers("SELECT slow", forever);
    service.next(isStart, { after: 400 });
    const controller = new AbortController();
    const stopped = stops();
    const work = failure(
      read(connection, "SELECT slow", { signal: controller.signal, ...stopped }),
    );
    await eventually(() => started().length > 0);
    const at = Date.now();
    controller.abort();
    expect(await work).toMatchObject({ code: "query-cancelled" });
    expect(Date.now() - at).toBeLessThan(200);
    expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
    const [cancel] = service.to(/\/cancel$/);
    expect(service.runs(cancel?.path.split("/").at(-2) ?? "")).toBe(false);
  });

  it("sends nothing where nothing was sent yet", async () => {
    const connection = await connect();
    service.next((seen) => seen.path === "/token", { after: 300 });
    const controller = new AbortController();
    const stopped = stops();
    const work = failure(
      read(connection, "SELECT 1 AS one", { signal: controller.signal, ...stopped }),
    );
    await eventually(() => service.seen.length > 0);
    controller.abort();
    expect(await work).toMatchObject({ code: "query-cancelled" });
    expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
    expect(service.seen.every((seen) => seen.host === SIGN_IN)).toBe(true);
  });

  it("is done at the time limit", async () => {
    const connection = await connect();
    service.answers("SELECT slow", forever);
    const stopped = stops();
    const error = await failure(read(connection, "SELECT slow", { timeoutMs: 400, ...stopped }));
    expect(error.code).toBe("query-timeout");
    expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
  });

  it("costs nothing where the rows only wait to be read", async () => {
    const connection = await connect();
    service.answers("SELECT n", { ...numbers(5000), bytesProcessed: 5, bytesBilled: 6 });
    // Left early by its reader.
    const reads: RunRead[] = [];
    const stopped = stops();
    const handle = await connection.run(
      { kind: "sql", text: "SELECT n", params: [], kinds: [] },
      options({ reportRead: (one) => reads.push(one), ...stopped }),
    );
    for await (const batch of handle.batches) {
      expect(batch.length).toBeGreaterThan(0);
      break;
    }
    expect(stopped.sent).toEqual([]);
    // Cancelled while its rows arrive: nothing of it runs, which is said.
    const controller = new AbortController();
    const cancelled = await connection.run(
      { kind: "sql", text: "SELECT n", params: [], kinds: [] },
      options({ signal: controller.signal, ...stopped }),
    );
    const rest = (async () => {
      for await (const _ of cancelled.batches) controller.abort();
    })();
    expect(await failure(rest)).toMatchObject({ code: "query-cancelled" });
    expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
    expect(service.to(/\/cancel$/)).toEqual([]);
    await eventually(() => reads.length > 0);
    expect(reads).toEqual([{ rows: null, bytes: 5, billedBytes: 6, final: true }]);
  });

  it("says so where it cannot be confirmed, once the job's own time limit has passed", async () => {
    const connection = await connect();
    service.answers("SELECT slow", forever);
    service.next((seen) => seen.path.endsWith("/cancel"), {
      status: 403,
      body: JSON.stringify(refusalBody(403, "accessDenied", "Access Denied: no, really")),
    });
    const stopped = stops();
    const at = Date.now();
    await failure(read(connection, "SELECT slow", { timeoutMs: 300, ...stopped }));
    const [outcome] = await Promise.all(stopped.sent);
    // The run's 300 ms and the margin its job was given.
    expect(Date.now() - at).toBeGreaterThanOrEqual(2200);
    expect(outcome).toMatchObject({ confirmed: false });
    expect(JSON.stringify(outcome)).toMatch(/refused the request to stop the statement/);
    expect(JSON.stringify(outcome)).not.toMatch(/really|accessDenied/);
  });

  it("is not confirmed by another job's end, nor by an answer that says none", async () => {
    const wrong: ((body: JsonObject) => void)[] = [
      (body) => {
        body.jobReference = { ...(body.jobReference as JsonObject), jobId: "another" };
        body.status = { state: "DONE" };
      },
      (body) => {
        body.status = { state: "FINISHED" };
      },
      (body) => {
        body.status = { state: "DONE", errorResult: "stopped" };
      },
      (body) => {
        body.error = "stopped";
      },
      (body) => delete body.status,
    ];
    await Promise.all(
      wrong.map(async (change, index) => {
        const connection = await connect({ location: "EU" });
        const text = `SELECT slow ${index}`;
        service.answers(text, { runsFor: Number.POSITIVE_INFINITY, bytesProcessed: 9 });
        const own = () => jobIn(started().find((seen) => seen.body.includes(text)));
        const asBefore = service.alters((body, seen) => {
          if (isStatus(seen) && seen.path.endsWith(`/${own().jobReference?.jobId}`)) change(body);
        });
        const reads: RunRead[] = [];
        const stopped = stops();
        const at = Date.now();
        await failure(
          read(connection, text, {
            timeoutMs: 300,
            reportRead: (one) => reads.push(one),
            ...stopped,
          }),
        );
        const [outcome] = await Promise.all(stopped.sent);
        expect({ index, outcome }).toMatchObject({ index, outcome: { confirmed: false } });
        // Kept for as long as the job may run.
        expect(Date.now() - at).toBeGreaterThanOrEqual(2200);
        expect(reads).toEqual([]);
        asBefore();
      }),
    );
  });

  it("is confirmed only once a job that came to be late, after it was asked for, has ended", async () => {
    const refusal = JSON.stringify(refusalBody(503, "backendError", "Not just now."));
    const unknown = JSON.stringify(refusalBody(403, "somethingNew", "No."));
    const late: [string, Instead, number][] = [
      ["its answer lost", { close: true, accepts: 1500 }, 1],
      ["refused within", { status: 503, body: refusal, accepts: 1500 }, 1],
      ["answered by another", { status: 403, body: "<html>No.</html>", accepts: 1500 }, 1],
      ["refused for nothing", { status: 403, body: '{"error":{}}', accepts: 1500 }, 1],
      ["refused for no reason there is", { status: 403, body: unknown, accepts: 1500 }, 1],
      ["answered with nothing", { body: "{}", accepts: 1500 }, 1],
      ["sent elsewhere", { status: 307, headers: { location: "/" }, accepts: 1500 }, 1],
      // Each time it is asked for, until the run gives up: nothing says that it will not come.
      ["refused within, each time", { status: 503, body: refusal, accepts: 6000 }, 4],
    ];
    service.cancelTakes = 300;
    await Promise.all(
      late.map(async ([name, instead, times], index) => {
        const connection = await connect({ location: "US" });
        const text = `SELECT late ${index}`;
        service.answers(text, { runsFor: Number.POSITIVE_INFINITY });
        const starts = () => started().filter((seen) => seen.body.includes(text));
        service.next((seen) => isStart(seen) && seen.body.includes(text), instead, times);
        const controller = new AbortController();
        const stopped = stops();
        const work = failure(read(connection, text, { signal: controller.signal, ...stopped }));
        await eventually(() => starts().length === times, 10_000);
        if (times === 1) controller.abort();
        await work;
        const job = jobIn(starts()[0]).jobReference?.jobId ?? "";
        expect(new Set(starts().map((seen) => jobIn(seen).jobReference?.jobId)).size).toBe(1);
        expect({ name, stops: stopped.sent.length }).toEqual({ name, stops: 1 });
        let settled = false;
        stopped.sent[0]?.then(() => {
          settled = true;
        });
        // Asked to stop, and told that there is no such job, which says nothing.
        const cancels = () => service.seen.filter((seen) => seen.path.endsWith(`/${job}/cancel`));
        await eventually(() => service.jobs.includes(job), 10_000);
        expect({ name, early: cancels().length > 0, settled }).toEqual({
          name,
          early: true,
          settled: false,
        });
        expect({ name, outcomes: await Promise.all(stopped.sent) }).toEqual({
          name,
          outcomes: [{ confirmed: true }],
        });
        expect(service.runs(job)).toBe(false);
        expect(service.jobs.filter((each) => each === job)).toHaveLength(1);
      }),
    );
  }, 40_000);

  it("is not asked for where BigQuery refused the statement each time", async () => {
    const connection = await connect({ location: "US" });
    for (const [status, reason, times] of [
      [403, "rateLimitExceeded", 4],
      [403, "quotaExceeded", 1],
      [400, "invalidQuery", 1],
    ] as const) {
      service.seen.length = 0;
      service.next(
        isStart,
        { status, body: JSON.stringify(refusalBody(status, reason, "No.")) },
        times,
      );
      const stopped = stops();
      await failure(read(connection, "SELECT 1 AS one", stopped));
      expect({ reason, starts: started().length }).toEqual({ reason, starts: times });
      expect(await Promise.all(stopped.sent)).toEqual([]);
      expect(service.seen.filter((seen) => isCancel(seen) || isStatus(seen))).toEqual([]);
    }
  }, 20_000);

  it("is asked for unless BigQuery refused the statement for a reason from before a start", () => {
    const whole = (status: number, reason: string, more: JsonObject = {}) => ({
      status,
      text: JSON.stringify({
        error: { ...(refusalBody(status, reason, "No.").error as JsonObject), ...more },
      }),
    });
    const nothing = ({ status, text }: { status: number; text: string }) => {
      const { reason, message, beforeStart } = readRefusal(status, text);
      return startedNothing(new ServiceError(status, reason, message, { beforeStart }));
    };
    for (const [status, reason] of [
      [400, "invalidQuery"],
      [400, "required"],
      [401, "unauthenticated"],
      [403, "accessDenied"],
      [403, "rateLimitExceeded"],
      [404, "notFound"],
    ] as const) {
      expect({ reason, nothing: nothing(whole(status, reason)) }).toEqual({
        reason,
        nothing: true,
      });
    }
    const uncertain = {
      "of a job that was made": whole(400, "jobInternalError"),
      "of a job that ran": whole(400, "resourcesExceeded"),
      "of a job that ended": whole(499, "stopped"),
      "a failure within": whole(500, "internalError"),
      "one of a failure's status": whole(503, "accessDenied"),
      "a reason of another status": whole(403, "invalidQuery"),
      "a status with no reasons": whole(429, "rateLimitExceeded"),
      "a reason there is none of": whole(403, "somethingNew"),
      "another status within": whole(403, "accessDenied", { code: 404 }),
      "no status within": whole(403, "accessDenied", { code: undefined }),
      "no reasons": whole(403, "accessDenied", { errors: [] }),
      "one reason of two": whole(403, "accessDenied", {
        errors: [{ reason: "accessDenied" }, { reason: "backendError" }],
      }),
      "nothing in it": { status: 403, text: '{"error":{}}' },
      "cut short": { status: 403, text: whole(403, "accessDenied").text.slice(0, -1) },
      "a page": { status: 403, text: "<html>No.</html>" },
    };
    for (const [name, answer] of Object.entries(uncertain)) {
      expect({ name, nothing: nothing(answer) }).toEqual({ name, nothing: false });
    }
    expect(startedNothing(new UnreadableAnswer("The answer is not JSON."))).toBe(false);
  });

  it("is asked for where there was a connection to send the statement on, and not before", async () => {
    // Nothing listens at the other of this machine's addresses.
    const nowhere = await connect(
      { location: "US" },
      {
        lookup: async (host) => [
          host === BIGQUERY ? { address: "::1", family: 6 } : { address: "127.0.0.1", family: 4 },
        ],
      },
    );
    const never = stops();
    const refused = await failure(read(nowhere, "SELECT 1 AS one", never));
    expect(refused.message).toMatch(/Nothing accepted the connection/);
    expect(await Promise.all(never.sent)).toEqual([]);
    // One that was open ends by the same name for a request it carried.
    const connection = await connect({ location: "US" });
    await read(connection, "SELECT 1 AS one");
    const error = Object.assign(new Error("read ECONNREFUSED"), { code: "ECONNREFUSED" });
    const ends = (message: unknown) => {
      const { request } = message as { request: ClientRequest };
      if (request.method === "POST" && request.path.includes("/jobs?")) request.destroy(error);
    };
    // Where some of it arrived all the same, nothing comes of it.
    service.next(isStart, { close: true }, 10);
    subscribe("http.client.request.start", ends);
    try {
      const stopped = stops();
      await failure(read(connection, "SELECT 1 AS one", { timeoutMs: 500, ...stopped }));
      expect(await Promise.all(stopped.sent)).toMatchObject([{ confirmed: false }]);
      expect(service.seen.some(isCancel)).toBe(true);
    } finally {
      unsubscribe("http.client.request.start", ends);
    }
  }, 20_000);

  it("is by the name Novi gave the job, whatever an answer calls it", async () => {
    service.answers("SELECT slow", forever);
    for (const change of [
      { projectId: "different-project" },
      { jobId: "another" },
      { location: "US" },
    ]) {
      for (const changes of [isStart, isPage]) {
        const connection = await connect({ location: "EU" });
        service.seen.length = 0;
        let changed = 0;
        service.alters((body, seen) => {
          if (!changes(seen) || changed > 0) return;
          changed += 1;
          body.jobReference = { ...(body.jobReference as JsonObject), ...change };
        });
        const stopped = stops();
        const error = await failure(read(connection, "SELECT slow", stopped));
        expect(error.code).toBe("datasource-unavailable");
        expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
        const id = jobIn(started()[0]).jobReference?.jobId ?? "";
        const cancels = service.seen.filter(isCancel);
        expect(cancels.map((seen) => [seen.path, seen.query.location])).toEqual([
          [`/bigquery/v2/projects/novi-test/jobs/${id}/cancel`, "EU"],
        ]);
        expect(service.runs(id)).toBe(false);
      }
    }
  });

  it("is what closing does with what runs", async () => {
    const connection = await connect();
    service.answers("SELECT slow", forever);
    const work = failure(read(connection, "SELECT slow"));
    await eventually(() => service.to(/^GET .*\/queries\//).length > 0);
    await connection.close();
    expect(await work).toMatchObject({ code: "datasource-unavailable" });
    const [poll] = service.to(/^GET .*\/queries\//);
    expect(service.runs(poll?.path.split("/").at(-1) ?? "")).toBe(false);
    await eventually(() => service.connections === 0);
    const before = service.seen.length;
    await failure(read(connection, "SELECT 1 AS one"));
    await failure(connection.test());
    expect(service.seen).toHaveLength(before);
  });
});

describe("a service that is busy or failing", () => {
  const refusal = (status: number, reason: string, headers: Record<string, string> = {}) => ({
    status,
    headers,
    body: JSON.stringify(refusalBody(status, reason, `Said the service: ${reason}`)),
  });

  it("is asked again for a statement by the same name, after as long as it asks", async () => {
    const connection = await connect();
    for (const instead of [
      refusal(403, "rateLimitExceeded"),
      refusal(429, "rateLimitExceeded", { "retry-after": "1" }),
      refusal(503, "backendError"),
    ]) {
      service.next(isStart, instead);
      const at = Date.now();
      const [before, jobs] = [started().length, service.jobs.length];
      expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
      const names = started()
        .slice(before)
        .map((seen) => jobIn(seen).jobReference?.jobId);
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(1);
      expect(service.jobs).toHaveLength(jobs + 1);
      if (instead.headers["retry-after"] !== undefined) {
        expect(Date.now() - at).toBeGreaterThanOrEqual(990);
      }
    }
  });

  it("runs a statement once, however the answer to its start is lost", async () => {
    const about = { ...numbers(1200), bytesProcessed: 1000, bytesBilled: 2000 };
    service.answers("SELECT billed", about);
    const lost: [string, Instead][] = [
      ["taken, and then the connection lost", { accepts: true, close: true }],
      ["taken, and then cut within its answer", { close: 20 }],
      ["taken, and then refused as busy", { accepts: true, ...refusal(503, "backendError") }],
      ["taken, and then failed within", { accepts: true, ...refusal(500, "internalError") }],
      ["taken, and then over a rate", { accepts: true, ...refusal(403, "rateLimitExceeded") }],
      ["not taken, and the connection lost", { close: true }],
      ["not taken, and failed within", refusal(500, "internalError")],
    ];
    // Where BigQuery finds a job without being told where to look, where it does not, and where Novi says.
    for (const [at, settings] of [
      ["US", {}],
      ["europe-west3", {}],
      ["europe-west3", { location: "europe-west3" }],
    ] as const) {
      service.location = at;
      const connection = await connect(settings);
      for (const [name, instead] of lost) {
        const before = service.jobs.length;
        service.seen.length = 0;
        service.next(isStart, instead);
        const reads: RunRead[] = [];
        const { rows, end, handle } = await read(connection, "SELECT billed", {
          maxReadBytes: 2000,
          reportRead: (one) => reads.push(one),
        });
        expect({ at, name, rows: rows.length, end }).toEqual({
          at,
          name,
          rows: 1200,
          end: { complete: true },
        });
        // One job, by one name, and what it cost, once.
        expect({ at, name, jobs: service.jobs.slice(before) }).toEqual({
          at,
          name,
          jobs: [handle.engineId],
        });
        expect(started().length).toBeLessThanOrEqual(2);
        for (const seen of started()) {
          expect(jobIn(seen).jobReference?.jobId).toBe(handle.engineId);
        }
        expect(reads).toEqual([{ rows: null, bytes: 1000, billedBytes: 2000, final: true }]);
      }
    }
  }, 60_000);

  it("accounts for a statement nothing was ever heard of", async () => {
    const connection = await connect({ location: "US" });
    service.next(isStart, { close: true }, 4);
    const stopped = stops();
    const at = Date.now();
    const error = await failure(
      read(connection, "SELECT 1 AS one", { timeoutMs: 6000, ...stopped }),
    );
    expect(error.code).toBe("datasource-unavailable");
    expect(new Set(started().map((seen) => jobIn(seen).jobReference?.jobId)).size).toBe(1);
    expect(started()).toHaveLength(4);
    // It might still come to be: Novi goes on asking to stop it until its own time limit.
    const [outcome] = await Promise.all(stopped.sent);
    expect(outcome).toMatchObject({ confirmed: false });
    expect(JSON.stringify(outcome)).toMatch(/knew of no statement by its name/);
    expect(Date.now() - at).toBeGreaterThanOrEqual(8000);
    expect(service.seen.filter(isCancel).length).toBeGreaterThan(1);
  }, 30_000);

  it("stops a statement whose start is not answered, by the name it was asked for", async () => {
    // One place, so what comes after shows when it was given up.
    const connection = await connect({ maxConnections: 1 });
    service.answers("SELECT slow", { runsFor: Number.POSITIVE_INFINITY });
    service.next(isStart, { stall: 20 });
    const controller = new AbortController();
    const stopped = stops();
    const work = failure(
      read(connection, "SELECT slow", { signal: controller.signal, ...stopped }),
    );
    await eventually(() => service.jobs.length === 1);
    const at = Date.now();
    controller.abort();
    expect(await work).toMatchObject({ code: "query-cancelled" });
    expect(Date.now() - at).toBeLessThan(200);
    expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
    expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
    // The answer's grace, long before the run's own limit of twenty seconds.
    expect(Date.now() - at).toBeLessThan(9000);
    expect(service.runs(service.jobs[0] ?? "")).toBe(false);
    expect(started()[0]?.closed).toBe(true);
  }, 30_000);

  it("is given up where it goes on answering for ever", async () => {
    const connection = await connect({ maxConnections: 1 });
    service.answers("SELECT n", numbers(3));
    // Its start, or its rows: never silent, and never done.
    for (const goesOn of [isStart, isPage]) {
      service.seen.length = 0;
      service.next(goesOn, { accepts: true, drip: 50 });
      const stopped = stops();
      const at = Date.now();
      const error = await failure(read(connection, "SELECT n", { timeoutMs: 700, ...stopped }));
      expect(error.code).toBe("query-timeout");
      expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
      // Two seconds past the run's own time, its job's is up, and its place is another's.
      expect(Date.now() - at).toBeLessThan(6500);
      expect(await Promise.all(stopped.sent)).toEqual([{ confirmed: true }]);
      expect(service.seen.find(goesOn)?.closed).toBe(true);
    }
    // One of Novi's own ends at the time it is given.
    const account = readServiceAccount(service.key());
    const rest = new Rest(
      { account, host: BIGQUERY, size: 1, port: service.port, plain: true },
      context(),
    );
    service.next((seen) => seen.path.endsWith("/datasets"), { drip: 50 });
    const at = Date.now();
    const whole = rest.json("catalog", {
      method: "GET",
      path: "/projects/novi-test/datasets",
      scope: "read",
      again: "safe",
      until: at + 600,
    });
    await expect(whole).rejects.toThrow();
    expect(Date.now() - at).toBeLessThan(3000);
    rest.close();
  }, 30_000);

  it("is asked again for a page of rows, which costs nothing", async () => {
    const connection = await connect();
    service.answers("SELECT n", numbers(2000));
    service.next(isPage, refusal(500, "internalError"));
    expect((await read(connection, "SELECT n")).rows).toHaveLength(2000);
    service.next(isPage, { close: true });
    expect((await read(connection, "SELECT n")).rows).toHaveLength(2000);
  });
});

describe("what BigQuery refuses", () => {
  it("is said in words that say what to do, with its own apart", async () => {
    const connection = await connect({ maxGigabytes: 100 });
    const cases: [number, string, string, string, RegExp][] = [
      [
        403,
        "accessDenied",
        "Access Denied: Project novi-test: User does not have bigquery.jobs.create permission in project novi-test.",
        "forbidden",
        /BigQuery Job User/,
      ],
      [
        403,
        "accessDenied",
        "Access Denied: Table novi-test:sales.orders: User does not have permission to query table novi-test:sales.orders, or perhaps it does not exist.",
        "forbidden",
        /BigQuery Data Viewer/,
      ],
      [
        404,
        "notFound",
        "Not found: Table novi-test:sales.gone was not found in location US",
        "query-failed",
        /does not find a table/,
      ],
      [
        400,
        "invalidQuery",
        "Cannot query over table 'novi-test.sales.events' without a filter over column(s) 'day', '_PARTITION_LOAD_TIME' that can be used for partition elimination",
        "query-failed",
        /^A table this question reads is read only with a filter on “day” or “_PARTITION_LOAD_TIME”/,
      ],
      [
        400,
        "invalidQuery",
        "Cannot query over table 'novi-test.sales.events' without a filter that can be used for partition elimination.",
        "query-failed",
        /is read only with a filter on the column it is kept in parts by, which its description names/,
      ],
      [
        400,
        "resourcesExceeded",
        "Resources exceeded during query execution: The query could not be executed in the allotted memory.",
        "query-failed",
        /ran out of the memory/,
      ],
      [
        499,
        "stopped",
        "Job execution was cancelled: User requested cancellation",
        "query-failed",
        /This query was stopped/,
      ],
      [
        400,
        "stopped",
        "Job execution was cancelled: Job timed out after 12s",
        "query-timeout",
        /took longer than allowed/,
      ],
      [
        403,
        "responseTooLarge",
        "Response too large to return.",
        "query-failed",
        /result, a step on the way to it, or one of its rows is larger than/,
      ],
      [
        403,
        "quotaExceeded",
        "Custom quota exceeded: Your usage exceeded the custom quota for QueryUsagePerDay",
        "query-failed",
        /used up a quota/,
      ],
      [
        403,
        "billingNotEnabled",
        "Billing has not been enabled for this project.",
        "datasource-unavailable",
        /Billing is not set up/,
      ],
      [
        403,
        "policyViolation",
        "VPC Service Controls: Request is prohibited",
        "forbidden",
        /organization/,
      ],
      [
        400,
        "invalidQuery",
        "int64 overflow: 9223372036854775807 + 1",
        "query-failed",
        /past the largest/,
      ],
      [400, "invalidQuery", "numeric overflow", "query-failed", /past the largest/],
      [
        400,
        "invalidQuery",
        "Unrecognized name: totl; Did you mean total? at [1:8]",
        "query-failed",
        /could not run this query/,
      ],
    ];
    // When its job ends, or before there is one; only a job that runs is stopped.
    const asked = cases.flatMap((each) =>
      each[1] === "stopped"
        ? [[each, false] as const]
        : [[each, false] as const, [each, true] as const],
    );
    for (const [[status, reason, message, code, words], atStart] of asked) {
      service.answers("SELECT wrong", {
        fails: { status, reason, message, ...(atStart && { atStart }) },
      });
      const error = await failure(read(connection, "SELECT wrong"));
      expect({ message, code: error.code }).toEqual({ message, code });
      expect(error.message).toMatch(words);
      // Its own words are for those who may see them, and never in what everyone reads.
      expect(error.message).not.toContain(message);
      if (code !== "datasource-unavailable" && reason !== "stopped") {
        expect(error.details).toMatchObject({ databaseMessage: message, databaseCode: reason });
      }
    }
  });

  it("names the table and the columns to filter on where the names can be those", async () => {
    const connection = await connect();
    const said = async (text: string, table: string, column: string) => {
      service.answers(text, {
        fails: {
          reason: "invalidQuery",
          message: `Cannot query over table '${table}' without a filter over column(s) '${column}' that can be used for partition elimination`,
        },
      });
      return (await failure(read(connection, text))).message;
    };
    const events = "SELECT * FROM `sales`.`events`";
    expect(await said(events, "novi-test.sales.events", "day")).toMatch(
      /^The table “events” is read only with a filter on “day”,/,
    );
    const token = carriedBy(started()[0]);
    expect(token).toMatch(/^ya29\./);
    for (const [table, column] of [
      [token, "day"],
      [`novi-test.sales.${token}`, "day"],
      ["novi-test.sales.events", token],
      ["novi-test.sales.events", `day ${token}`],
      ["novi-test.sales.events", "day; see https://example.com/help"],
      ["novi-test.sales.events", "d".repeat(301)],
    ] as const) {
      const message = await said(events, table, column);
      expect(message).toMatch(/is read only with a filter on/);
      expect(message).not.toMatch(/ya29|stand-in|example\.com|dddd|hidden/);
    }
  });

  it("names its place in the statement", async () => {
    const connection = await connect();
    const text = "SELECT\n\t'é😀', totl\nFROM t";
    service.answers(text, {
      fails: { reason: "invalidQuery", message: "Unrecognized name: totl at [2:15]" },
    });
    const error = await failure(read(connection, text));
    expect(error.details).toMatchObject({ databasePositionUnit: "character" });
    const at = Number(error.details?.databasePosition);
    expect([...text].slice(at - 1).join("")).toMatch(/^totl/);
    expect(placeIn(text, "no place")).toBeUndefined();
    expect(placeIn(text, "beyond the end at [9:1]")).toBeUndefined();
  });

  it("holds the key and the tokens nowhere a person or a log can read", async () => {
    const key = JSON.parse(service.key()) as { private_key: string };
    const line = key.private_key.split("\n")[3] ?? "";
    expect(line.length).toBeGreaterThan(40);
    const connection = await connect();
    await read(connection, "SELECT 1 AS one");
    const token = carriedBy(started()[0]);
    expect(token).toMatch(/^ya29\./);
    const said = `Said back: ${token} and ${line}`;
    const errors: NoviError[] = [];
    for (const [status, reason] of [
      [400, "invalidQuery"],
      [403, "accessDenied"],
      [400, "resourcesExceeded"],
      [418, "somethingNew"],
    ] as const) {
      service.answers("SELECT echo", { fails: { status, reason, message: said } });
      errors.push(await failure(read(connection, "SELECT echo")));
      service.next((seen) => seen.path.endsWith("/datasets"), {
        status,
        body: JSON.stringify(refusalBody(status, reason, said)),
      });
      errors.push(await failure(connection.test()));
    }
    for (const error of errors) {
      const everything = JSON.stringify([error.message, error.toBody(), error.stack]);
      expect(everything).not.toContain(token);
      expect(everything).not.toContain(line);
      expect(error.cause).toBeUndefined();
    }
    expect(JSON.stringify(errors[0]?.details)).toContain("[hidden]");
  });

  it("hides the token a refused request carried, though another replaced it meanwhile", async () => {
    const connection = await connect({ maxConnections: 2 });
    await read(connection, "SELECT 1 AS one");
    const token = carriedBy(started()[0]);
    service.answers("SELECT before", {});
    service.next((seen) => seen.body.includes("SELECT before"), {
      after: 400,
      status: 400,
      body: JSON.stringify(refusalBody(400, "invalidQuery", `Said back: ${token}`)),
    });
    const before = failure(read(connection, "SELECT before"));
    await eventually(() => service.seen.some((seen) => seen.body.includes("SELECT before")));
    // Google takes the token no more, which another statement finds out first.
    service.forgetTokens();
    expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
    expect(carriedBy(started().at(-1))).not.toBe(token);
    const error = await before;
    expect(JSON.stringify(error.details)).toContain("Said back: [hidden]");
    expect(everythingOf(error)).not.toContain(token);
    // One that ended while its request was answered is held no more, and is not said back either.
    const late = await connect();
    service.next((seen) => seen.body.includes("SELECT before"), { after: 1200 });
    let carried = "";
    service.answers("SELECT before", {
      fails: { reason: "invalidQuery", message: "Said back: ", atStart: true },
    });
    service.alters((body, seen) => {
      if (seen.host === SIGN_IN) body.expires_in = 1;
      if (!seen.body.includes("SELECT before")) return;
      carried = carriedBy(seen);
      const refusal = body.error as { message: string };
      refusal.message += carried;
    });
    const ended = await failure(read(late, "SELECT before"));
    expect(carried).toMatch(/^ya29\./);
    expect(JSON.stringify(ended.details)).toContain("Said back: [hidden]");
    expect(everythingOf(ended)).not.toContain(carried);
  });

  it("shows a reason the reference lists, and the status of any other", async () => {
    const connection = await connect();
    const code = async (status: number, reason: string) => {
      service.answers("SELECT wrong", { fails: { status, reason, message: "No." } });
      return (await failure(read(connection, "SELECT wrong"))).details?.databaseCode;
    };
    expect(await code(400, "invalidQuery")).toBe("invalidQuery");
    expect(await code(418, "somethingNew")).toBe("418");
    expect(await code(400, "a reason with more to say")).toBe("400");
  });

  it("lets no part of any answer say a token back, to a person or a log", async () => {
    const id: WireField[] = [{ name: "id", type: "INTEGER", description: "A number" }];
    /** A service of its own, and a connection to it, with what the acts below ask for. */
    const fresh = async (escaped = false) => {
      const one = await new BigqueryStandIn().start();
      // A token with one of its characters written by its number is the token again once it is read.
      if (escaped) one.writes = (body) => JSON.stringify(body).replaceAll("ya29", "ya\\u00329");
      one.projects["novi-test"] = { sales: { tables: { orders: { schema: id } } } };
      one.answers("SELECT 1 AS one", numbers(1));
      one.answers("SELECT n", numbers(1200));
      one.answers("SELECT 1/0", { runsFor: 50, fails: { reason: "invalidQuery", message: "No." } });
      one.answers("SELECT slow", { runsFor: Number.POSITIVE_INFINITY });
      const driver = bigqueryDriver({ plainHttp: { port: one.port } });
      const connection = await driver.connect({ key: one.key() }, context());
      const end = async () => {
        await connection.close();
        await one.stop();
      };
      return { one, connection, end };
    };
    const running = async (connection: Connection, text: string, extra: Partial<RunOptions>) => {
      const sent: Promise<StopOutcome>[] = [];
      const reads: RunRead[] = [];
      const outcome = await read(connection, text, {
        timeoutMs: 10_000,
        lingering: (stopped) => void sent.push(stopped),
        reportRead: (one) => reads.push(one),
        ...extra,
      }).then(
        ({ rows, handle }) => [rows, handle.columns, handle.engineId],
        (error) => everythingOf(error),
      );
      return [outcome, await Promise.all(sent), reads];
    };
    const acts: Record<string, (connection: Connection) => Promise<unknown>> = {
      test: (connection) => connection.test(),
      list: async (connection) => {
        const tables: IntrospectedTable[] = [];
        for await (const page of connection.introspect()) tables.push(...page);
        return tables;
      },
      describe: async (connection) => {
        const { columns } = await connection.run(
          { kind: "sql", text: "SELECT n", params: [], kinds: [], describeOnly: true },
          options(),
        );
        return columns;
      },
      run: (connection) => running(connection, "SELECT n", {}),
      fail: (connection) => running(connection, "SELECT 1/0", {}),
      stop: (connection) => running(connection, "SELECT slow", { timeoutMs: 200 }),
    };
    type Place = { act: string; asked: string; path: string[] };
    // What a request asks, not which in turn it is: how often a job is asked after is the clock's.
    const askedBy = (seen: Seen) =>
      [
        seen.method,
        seen.path.replace(/(\/(?:jobs|queries)\/)[^/]+/, "$1*"),
        ...("pageToken" in seen.query ? ["a later page"] : []),
      ].join(" ");
    const textsIn = (value: unknown): string[][] => {
      if (typeof value === "string") return [[]];
      if (typeof value !== "object" || value === null) return [];
      return Object.entries(value).flatMap(([key, part]) =>
        textsIn(part).map((path) => [key, ...path]),
      );
    };
    // Every text of every answer to each act, as it goes well.
    const places = new Map<string, Place>();
    for (const [act, work] of Object.entries(acts)) {
      const { one, connection, end } = await fresh();
      one.alters((body, seen) => {
        if (seen.host === SIGN_IN) return;
        // A row's values are data.
        for (const path of textsIn(body)) {
          const place = { act, asked: askedBy(seen), path };
          if (path[0] !== "rows") places.set(JSON.stringify(place), place);
        }
      });
      await work(connection).catch(() => undefined);
      await end();
    }
    expect(new Set([...places.values()].map(({ act }) => act))).toEqual(new Set(Object.keys(acts)));
    expect(places.size).toBeGreaterThan(40);
    const leaks: (Place & { escaped: boolean })[] = [];
    const unasked: typeof leaks = [];
    const attempt = async (place: Place, escaped: boolean, tries = 5): Promise<void> => {
      const { one, connection, end } = await fresh(escaped);
      let token = "";
      // The first answer to such a request that has a text there.
      one.alters((body, seen) => {
        if (seen.host === SIGN_IN || token !== "" || askedBy(seen) !== place.asked) return;
        const holder = place.path
          .slice(0, -1)
          .reduce<unknown>((value, key) => (value as Record<string, unknown>)?.[key], body);
        const last = place.path.at(-1) ?? "";
        if (typeof holder !== "object" || holder === null) return;
        const holding = holder as Record<string, unknown>;
        if (typeof holding[last] !== "string") return;
        token = seen.headers.authorization?.slice(7) ?? "";
        holding[last] = token;
      });
      const outcome = await acts[place.act]?.(connection).catch(everythingOf);
      await end();
      if (token !== "") {
        if (JSON.stringify(outcome).includes(token)) leaks.push({ ...place, escaped });
      } else if (tries > 1) {
        // On a busy machine a run can end by its own clock before it asks this.
        await attempt(place, escaped, tries - 1);
      } else {
        unasked.push({ ...place, escaped });
      }
    };
    // Many at once: a stop that is not confirmed waits for its job's own limit.
    const waiting = [...places.values()].flatMap((place) => [
      { place, escaped: false },
      { place, escaped: true },
    ]);
    const worker = async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        await attempt(next.place, next.escaped);
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    expect({ leaks, unasked }).toEqual({ leaks: [], unasked: [] });
  }, 120_000);

  it("reads a token said back in a refusal that is not BigQuery's, however it is written", async () => {
    const connection = await connect();
    for (const written of [
      (token: string) => `<p>${token}</p>`,
      (token: string) => `{"detail":"${token.replace("29", "\\u00329")}"}`,
      (token: string) => `{"error":{"message":"${token.replace("29", "\\u00329")}"}}`,
    ]) {
      let token = "";
      const what: Instead = { status: 400 };
      service.next((seen) => {
        if (!isStart(seen)) return false;
        token = carriedBy(seen);
        what.body = written(token);
        return true;
      }, what);
      const error = await failure(read(connection, "SELECT 1 AS one"));
      expect(token).toMatch(/^ya29\./);
      expect(JSON.stringify(error.details)).toContain("[hidden]");
      expect(everythingOf(error)).not.toContain(token.slice(6));
    }
  });

  it("gives a value that is a token as any other value", async () => {
    const connection = await connect();
    service.answers("SELECT text", { schema: [{ name: "t", type: "STRING" }], rows: [["-"]] });
    let token = "";
    service.alters((body, seen) => {
      if (!isPage(seen)) return;
      token = carriedBy(seen);
      body.rows = [{ f: [{ v: token }] }];
    });
    expect((await read(connection, "SELECT text")).rows).toEqual([[token]]);
  });

  it("keeps the head of a long refusal, and says how long it was", async () => {
    const connection = await connect();
    const message = `Syntax error: ${"bad ".repeat(50_000)}`;
    service.answers("SELECT long", { fails: { reason: "invalidQuery", message } });
    const error = await failure(read(connection, "SELECT long"));
    const kept = String(error.details?.databaseMessage);
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(16 * 1024);
    expect(kept).toMatch(/^Syntax error: bad bad .*message cut, \d+ bytes in full/s);
    // Its reason comes after the message, past what is kept: the status stands for it.
    expect(error.details?.databaseCode).toBe("400");
  });
});

describe("a run's room", () => {
  it("is had with a statement's place, or neither, and nothing is sent before", async () => {
    const connection = await connect({ maxConnections: 1 });
    const room = new RecordingRoom(8 * 2 ** 20, { notYet: 1 });
    const work = read(connection, "SELECT 1 AS one", { room });
    await room.turning();
    expect(service.seen).toEqual([]);
    // The place it does not hold meanwhile serves another.
    expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
    room.offer();
    expect((await work).rows).toEqual([["1"]]);
    expect({ readied: room.readied, early: room.early, taken: room.taken }).toEqual({
      readied: 1,
      early: 0,
      taken: 0,
    });
  });

  it("holds every row taken in, and gives back all of it", async () => {
    const connection = await connect();
    service.answers("SELECT wide", {
      schema: [{ name: "t", type: "STRING" }],
      rows: Array.from({ length: 300 }, () => ["y".repeat(100_000)]),
    });
    const room = new RecordingRoom(5 * 2 ** 20);
    const { rows } = await read(connection, "SELECT wide", { room });
    expect(rows).toHaveLength(300);
    expect(room.taken).toBe(0);
    // A batch and the row that passes it, of the thirty megabytes there are.
    expect(room.peak).toBeLessThan(6 * 2 ** 20);
    expect(room.overdrawn).toBe(0);
  });

  it("drops a row it cannot take, saying how large it was", async () => {
    const connection = await connect();
    service.answers("SELECT wide", {
      schema: [{ name: "t", type: "STRING" }],
      rows: [["z".repeat(9_000_000)]],
    });
    const room = new RecordingRoom(5 * 2 ** 20, { grant: "refuse" });
    const outcome = await read(connection, "SELECT wide", { room }).then(
      ({ rows }) => rows,
      (error: unknown) => error,
    );
    // Refused as it asked for room to read on, with none of it kept.
    if (Array.isArray(outcome)) expect(outcome).toEqual([[{ oversize: expect.any(Number) }]]);
    else expect(outcome).toMatchObject({ message: "no room" });
    expect(room.taken).toBe(0);
    expect((await read(connection, "SELECT 1 AS one")).rows).toEqual([["1"]]);
  });
});

describe("what a statement read", () => {
  it("is reported once, with the end of its rows, whether it was answered at once or followed", async () => {
    const connection = await connect();
    const about = { ...numbers(1200), bytesProcessed: 4096, bytesBilled: 10_485_760 };
    service.answers("SELECT at once", about);
    service.answers("SELECT later", { ...about, runsFor: 300 });
    for (const text of ["SELECT at once", "SELECT later"]) {
      const reads: RunRead[] = [];
      await read(connection, text, { reportRead: (one) => reads.push(one) });
      expect({ text, reads }).toEqual({
        text,
        reads: [{ rows: null, bytes: 4096, billedBytes: 10_485_760, final: true }],
      });
      // Cut by a limit, it cost as much.
      reads.length = 0;
      await read(connection, text, { reportRead: (one) => reads.push(one), maxRows: 10 });
      expect(reads).toEqual([{ rows: null, bytes: 4096, billedBytes: 10_485_760, final: true }]);
    }
    // Asked for once a run, and only by one that wants it.
    expect(service.seen.filter(isStatus)).toHaveLength(4);
    await read(connection, "SELECT later");
    await connection.close();
    expect(service.seen.filter(isStatus)).toHaveLength(4);
  });

  it("is not waited for long, and is reported all the same", async () => {
    const connection = await connect();
    service.answers("SELECT n", { ...numbers(3), bytesProcessed: 5, bytesBilled: 6 });
    service.next(isStatus, { after: 4500 });
    const reads: RunRead[] = [];
    const at = Date.now();
    const { rows } = await read(connection, "SELECT n", { reportRead: (one) => reads.push(one) });
    expect(rows).toHaveLength(3);
    expect(Date.now() - at).toBeLessThan(4400);
    expect(reads).toEqual([]);
    await eventually(() => reads.length > 0);
    expect(reads).toEqual([{ rows: null, bytes: 5, billedBytes: 6, final: true }]);
  }, 30_000);
});

describe("listing tables", () => {
  const id: WireField[] = [{ name: "id", type: "INTEGER", mode: "REQUIRED" }];
  const all = async (
    connection: Connection,
    options?: Parameters<Connection["introspect"]>[0],
  ): Promise<IntrospectedTable[]> => {
    const tables: IntrospectedTable[] = [];
    for await (const page of connection.introspect(options)) tables.push(...page);
    return tables;
  };
  const names = (tables: readonly IntrospectedTable[]) =>
    tables.map((table) => `${table.schema}/${table.name}`);

  it("gives each dataset's in order, whatever order the service keeps, and runs nothing", async () => {
    service.projects["novi-test"] = {
      web: { tables: { visits: { schema: id }, Zed: { schema: id }, a_b: { schema: id } } },
      Sales: { tables: { orders: { schema: id } } },
      empty: { tables: {} },
    };
    service.projects["shared-data"] = { geo: { tables: { cities: { schema: id } } } };
    const connection = await connect({ projects: "shared-data\nnovi-test" });
    const listed = await all(connection);
    expect(names(listed)).toEqual([
      "Sales/orders",
      "shared-data.geo/cities",
      "web/Zed",
      "web/a_b",
      "web/visits",
    ]);
    expect(names(await all(connection, { schemas: ["web", "shared-data.geo"] }))).toEqual([
      "shared-data.geo/cities",
      "web/Zed",
      "web/a_b",
      "web/visits",
    ]);
    // On from any table, one no longer there among them.
    for (const after of [
      ...listed.map(({ schema, name }) => ({ schema, name })),
      { schema: "web", name: "b" },
      { schema: "gone", name: "x" },
    ]) {
      const from = listed.filter(
        ({ schema, name }) =>
          String(schema) > String(after.schema) || (schema === after.schema && name > after.name),
      );
      expect(names(await all(connection, { after }))).toEqual(names(from));
    }
    expect(service.to(/^POST .*(queries|jobs)/)).toEqual([]);
  });

  it("describes a table's columns, keys, and parts", async () => {
    service.projects["novi-test"] = {
      sales: {
        tables: {
          orders: {
            schema: [
              { name: "id", type: "INTEGER", mode: "REQUIRED", description: "The order's number" },
              { name: "customer_id", type: "INTEGER" },
              { name: "day", type: "DATE" },
              {
                name: "device",
                type: "RECORD",
                fields: [
                  { name: "category", type: "STRING", mode: "REQUIRED" },
                  { name: "os", type: "RECORD", fields: [{ name: "name", type: "STRING" }] },
                ],
              },
              {
                name: "lines",
                type: "RECORD",
                mode: "REPEATED",
                fields: [{ name: "sku", type: "STRING" }],
              },
            ],
            more: {
              description: "What was sold",
              numRows: "120000000000",
              timePartitioning: { type: "DAY", field: "day" },
              requirePartitionFilter: true,
              clustering: { fields: ["customer_id", "id"] },
              tableConstraints: {
                primaryKey: { columns: ["id"] },
                foreignKeys: [
                  {
                    referencedTable: {
                      projectId: "novi-test",
                      datasetId: "people",
                      tableId: "customers",
                    },
                    columnReferences: [
                      { referencingColumn: "customer_id", referencedColumn: "id" },
                    ],
                  },
                  {
                    referencedTable: { projectId: "p", datasetId: "d", tableId: "t" },
                    columnReferences: [
                      { referencingColumn: "id", referencedColumn: "a" },
                      { referencingColumn: "day", referencedColumn: "b" },
                    ],
                  },
                ],
              },
            },
          },
          arrivals: { schema: id, more: { timePartitioning: { type: "HOUR" } } },
          ranged: { schema: id, more: { rangePartitioning: { field: "id" } } },
          clustered: {
            schema: [...id, { name: "at", type: "TIMESTAMP" }, { name: "day", type: "DATE" }],
            more: {
              timePartitioning: { type: "HOUR" },
              clustering: { fields: ["id", "at", "day"] },
            },
          },
          files: {
            schema: id,
            more: {
              type: "EXTERNAL",
              externalDataConfiguration: {
                hivePartitioningOptions: { fields: ["id"], requirePartitionFilter: true },
              },
            },
          },
          recent: { schema: id, more: { type: "VIEW", view: { useLegacySql: false } } },
          rolled: { schema: id, more: { type: "MATERIALIZED_VIEW", numRows: "7" } },
          // What no query of Novi's can read.
          old_view: { schema: id, more: { type: "VIEW", view: { useLegacySql: true } } },
        },
      },
    };
    const listed = await all(await connect());
    const byName = new Map(listed.map((table) => [table.name, table]));
    expect([...byName.keys()]).toEqual([
      "arrivals",
      "clustered",
      "files",
      "orders",
      "ranged",
      "recent",
      "rolled",
    ]);
    const orders = byName.get("orders");
    expect(orders).toMatchObject({
      schema: "sales",
      kind: "table",
      description: "What was sold\nBigQuery reads this table only with a filter on “day”.",
      rowEstimate: 120_000_000_000,
      partitionKey: ["day"],
      sortKey: ["customer_id", "id"],
      foreignKeys: [
        {
          column: "customer_id",
          references: { schema: "people", table: "customers", column: "id" },
          enforced: false,
        },
      ],
    });
    expect(
      orders?.columns.map(({ name, baseType, nullable, position }) => [
        name,
        baseType,
        nullable,
        position,
      ]),
    ).toEqual([
      ["id", "integer", false, 0],
      ["customer_id", "integer", true, 1],
      ["day", "date", true, 2],
      ["device.category", "string", true, 3],
      ["device.os.name", "string", true, 4],
      ["lines", "json", false, 5],
    ]);
    expect(orders?.columns[0]).toMatchObject({
      primaryKey: false,
      declaredPrimaryKey: true,
      description: "The order's number",
    });
    expect(byName.get("arrivals")).toMatchObject({
      partitionKey: ["_PARTITIONTIME"],
      columns: [{ name: "id" }, { name: "_PARTITIONTIME", temporalStorage: "instant" }],
    });
    // What it is kept in parts by, else the first time it is sorted by; never when its rows arrived.
    expect(
      Object.fromEntries(
        ["orders", "arrivals", "ranged", "clustered", "recent"].map((name) => [
          name,
          byName.get(name)?.mainTime,
        ]),
      ),
    ).toEqual({ orders: "day", arrivals: null, ranged: null, clustered: "at", recent: null });
    expect(byName.get("ranged")?.partitionKey).toEqual(["id"]);
    expect(byName.get("files")).toMatchObject({
      kind: "external",
      partitionKey: ["id"],
      rowEstimate: null,
      description: "BigQuery reads this table only with a filter on “id”.",
    });
    expect(byName.get("recent")).toMatchObject({ kind: "view", rowEstimate: null });
    expect(byName.get("rolled")).toMatchObject({ kind: "materialized-view", rowEstimate: 7 });
  });

  it("holds a page of tables at a time, asking for a few at once", async () => {
    service.namesPerPage = 1000;
    service.projects["novi-test"] = {
      many: {
        tables: Object.fromEntries(
          Array.from({ length: 500 }, (_, index) => [
            `t${String(index).padStart(4, "0")}`,
            { schema: id },
          ]),
        ),
      },
    };
    const connection = await connect();
    let listed = 0;
    for await (const page of connection.introspect()) {
      expect(page.length).toBeLessThanOrEqual(48);
      // Nothing past the page is asked for until it is taken.
      const described = service.to(/^GET .*\/tables\//).length;
      listed += page.length;
      expect(described).toBe(listed);
    }
    expect(listed).toBe(500);
    expect(service.mostAtOnce).toBeLessThanOrEqual(8);
  });

  it("leaves out datasets kept where its statements do not run", async () => {
    service.projects["novi-test"] = {
      here: { location: "EU", tables: { t: { schema: id } } },
      there: { location: "US", tables: { t: { schema: id } } },
    };
    expect(names(await all(await connect({ location: "eu" })))).toEqual(["here/t"]);
    expect(names(await all(await connect()))).toEqual(["here/t", "there/t"]);
  });

  it("passes over what is dropped while it lists, and fails where it cannot tell what there is", async () => {
    service.projects["novi-test"] = {
      a: { tables: { kept: { schema: id }, dropped: { schema: id } } },
      b: { tables: { t: { schema: id } } },
    };
    const connection = await connect();
    service.next((seen) => seen.path.endsWith("/tables/dropped"), {
      status: 404,
      body: JSON.stringify(refusalBody(404, "notFound", "Not found: Table novi-test:a.dropped")),
    });
    service.next((seen) => seen.path.endsWith("/datasets/b/tables"), {
      status: 404,
      body: JSON.stringify(refusalBody(404, "notFound", "Not found: Dataset novi-test:b")),
    });
    expect(names(await all(connection))).toEqual(["a/kept"]);
    // A listing that ends says it covered everything; one that cannot must not end.
    service.next((seen) => seen.path.endsWith("/datasets"), {
      body: JSON.stringify({
        kind: "bigquery#datasetList",
        datasets: [],
        unreachable: ["europe-west5"],
      }),
    });
    const unreached = await failure(all(connection));
    expect(unreached.code).toBe("datasource-unavailable");
    expect(unreached.message).toMatch(/one of its locations/);
    service.next(
      (seen) => seen.path.endsWith("/tables"),
      { status: 500, body: JSON.stringify(refusalBody(500, "internalError", "Oops")) },
      4,
    );
    expect(await failure(all(connection))).toMatchObject({ code: "datasource-unavailable" });
  }, 30_000);

  it("leaves them out where the settings name them, too, and asks where one is kept", async () => {
    service.projects["novi-test"] = {
      here: { location: "EU", tables: { t: { schema: id } } },
      there: { location: "US", tables: { t: { schema: id } } },
    };
    const connection = await connect({ location: "EU" });
    const listed = await all(connection, { schemas: ["here", "there", "gone"] });
    expect(names(listed)).toEqual(["here/t"]);
    expect(service.to(/datasets\/(there|gone)\/tables/)).toEqual([]);
    // A list that does not say where each is kept is not guessed at.
    const asBefore = service.alters((body) => {
      for (const item of (body.datasets ?? []) as JsonObject[]) delete item.location;
    });
    expect(names(await all(connection))).toEqual(["here/t"]);
    asBefore();
    const asked = service.alters((body, seen) => {
      if (seen.path.endsWith("/datasets/here")) delete body.location;
    });
    expect(await failure(all(connection, { schemas: ["here"] }))).toMatchObject({
      code: "datasource-unavailable",
    });
    asked();
  });

  it("fails where a page is not one of its list, and never ends as if there were nothing", async () => {
    service.projects["novi-test"] = {
      a: { tables: Object.fromEntries(["t1", "t2", "t3"].map((name) => [name, { schema: id }])) },
    };
    const connection = await connect();
    const one = { projectId: "novi-test", datasetId: "a", tableId: "t1" };
    const long = "x".repeat(1_000_000);
    const wrong: Record<string, (body: JsonObject, list: "datasets" | "tables") => void> = {
      "nothing at all": (body) => {
        for (const name of Object.keys(body)) delete body[name];
      },
      "another list": (body) => {
        body.kind = "bigquery#modelList";
      },
      "a list that is text": (body, list) => {
        body[list] = "bad";
      },
      "a list that is an object": (body, list) => {
        body[list] = {};
      },
      "an item that is none": (body, list) => {
        body[list] = [null];
      },
      "an item with no name": (body, list) => {
        body[list] = [{ kind: "bigquery#table" }];
      },
      "an item of another project": (body, list) => {
        const elsewhere = { ...one, projectId: "different-project" };
        body[list] = [{ datasetReference: elsewhere, tableReference: elsewhere }];
      },
      "a token that is none": (body) => {
        body.nextPageToken = 5;
      },
      "a token no address holds": (body) => {
        body.nextPageToken = long;
      },
      "an error beside it": (body) => {
        body.error = "denied";
      },
      "the page before it": (body) => {
        body.nextPageToken = "again";
      },
    };
    const page = (list: string) => (seen: Seen) => seen.path.endsWith(`/${list}`);
    for (const list of ["datasets", "tables"] as const) {
      for (const [name, change] of Object.entries(wrong)) {
        service.seen.length = 0;
        const asBefore = service.alters((body, seen) => {
          if (page(list)(seen) && body.kind !== undefined) change(body, list);
        });
        // The token is one it gave, so that only its coming again is wrong.
        if (name === "the page before it") {
          service.next((seen) => seen.query.pageToken === "again", {
            body: JSON.stringify({
              kind: list === "tables" ? "bigquery#tableList" : "bigquery#datasetList",
              nextPageToken: "again",
            }),
          });
        }
        const error = await failure(all(connection));
        expect({ list, name, code: error.code }).toEqual({
          list,
          name,
          code: "datasource-unavailable",
        });
        expect(service.seen.filter(page(list)).length).toBeLessThanOrEqual(2);
        asBefore();
      }
    }
    // Its count is not how many it lists: with none, with one of three, with one named twice, or with more.
    service.namesPerPage = 1000;
    const some = (...tables: string[]) =>
      tables.map((tableId) => ({ kind: "bigquery#table", tableReference: { ...one, tableId } }));
    const counted: Record<string, JsonObject> = {
      none: { tables: [], totalItems: 3 },
      "one of three": { tables: some("t1"), totalItems: 3 },
      "one of three twice": { tables: some("t1", "t1", "t2"), totalItems: 3 },
      "more than there are": { tables: some("t1", "t2", "t3"), totalItems: 2 },
      // A table's own resource is no list, whatever stands beside it.
      "a table": { kind: "bigquery#table", tables: undefined, totalItems: undefined },
    };
    for (const [name, change] of Object.entries(counted)) {
      const asBefore = service.alters((body, seen) => {
        if (page("tables")(seen)) Object.assign(body, change);
      });
      const error = await failure(all(connection));
      expect({ name, code: error.code }).toEqual({ name, code: "datasource-unavailable" });
      asBefore();
    }
    // One page counts them otherwise than the page before it.
    service.namesPerPage = 2;
    const recounted = service.alters((body, seen) => {
      if (page("tables")(seen) && seen.query.pageToken === undefined) body.totalItems = 4;
    });
    expect(await failure(all(connection))).toMatchObject({ code: "datasource-unavailable" });
    recounted();
    expect(names(await all(connection))).toEqual(["a/t1", "a/t2", "a/t3"]);
  });

  it("goes on past a table BigQuery does not describe, giving none of its columns", async () => {
    service.projects["novi-test"] = {
      a: { tables: Object.fromEntries(["t1", "t2", "t3"].map((name) => [name, { schema: id }])) },
      b: { tables: { t: { schema: id } } },
    };
    const connection = await connect();
    const isTable = (seen: Seen) => seen.path.endsWith("/tables/t2");
    const good: JsonObject = { name: "id", type: "INTEGER" };
    const fields = (...given: Json[]): JsonObject => ({ schema: { fields: given } });
    const reads = "BigQuery describes this table in a way Novi cannot read.";
    const wrong: [string, JsonObject | Instead, string][] = [
      ["a field with no name", fields(good, { type: "STRING" }), reads],
      ["a field with an empty name", fields(good, { name: "", type: "STRING" }), reads],
      ["a field with no type", fields(good, { name: "x" }), reads],
      ["a field with an empty type", fields(good, { name: "x", type: "" }), reads],
      ["a field that is a list", fields(good, ["x", "STRING"]), reads],
      ["a field that is none", fields(good, null), reads],
      ["a record with no fields", fields(good, { name: "x", type: "RECORD" }), reads],
      ["one name twice", fields(good, good), reads],
      ["fields that are text", { schema: { fields: "id" } }, reads],
      ["parts by what is no name", { timePartitioning: { type: "DAY", field: 5 } }, reads],
      ["another table", { tableReference: { projectId: "novi-test", datasetId: "a" } }, reads],
      ["an error", { error: "denied" }, reads],
      ["no columns", { schema: undefined }, "BigQuery gives this table no columns."],
      ["no fields", { schema: { fields: [] } }, "BigQuery gives this table no columns."],
      ["what is cut short", { rewrite: (text) => text.slice(0, -9) }, reads],
      ["what is no answer", { body: "<html>Sign in to the proxy</html>" }, reads],
      [
        "a refusal of this one",
        { status: 403, body: JSON.stringify(refusalBody(403, "accessDenied", "Access Denied.")) },
        "The service account may not read this. Grant it the role BigQuery Data Viewer",
      ],
      [
        "a refusal in BigQuery's words",
        { status: 400, body: JSON.stringify(refusalBody(400, "invalid", "Its source is gone.")) },
        "BigQuery refused this: Its source is gone.",
      ],
    ];
    for (const [name, what, why] of wrong) {
      let asBefore = () => {};
      if ("body" in what || "rewrite" in what) service.next(isTable, what as Instead);
      else {
        asBefore = service.alters((body, seen) => {
          if (isTable(seen)) Object.assign(body, what);
        });
      }
      const listed = await all(connection);
      expect({ name, listed: names(listed) }).toEqual({
        name,
        listed: ["a/t1", "a/t2", "a/t3", "b/t"],
      });
      const [first, unread, ...rest] = listed;
      expect({ name, unread }).toMatchObject({
        name,
        unread: { columns: [], foreignKeys: [], unread: expect.stringContaining(why) },
      });
      for (const table of [first, ...rest]) {
        expect(table?.columns).toHaveLength(1);
        expect(table).not.toHaveProperty("unread");
      }
      asBefore();
    }
    // What fails for every table ends the listing: the way there, and what the account may ask in all.
    for (const [status, reason, times] of [
      [500, "internalError", 4],
      [403, "quotaExceeded", 1],
      [401, "unauthenticated", 2],
    ] as const) {
      const refused = { status, body: JSON.stringify(refusalBody(status, reason, "No.")) };
      service.next(isTable, refused, times);
      expect({ reason, code: (await failure(all(connection))).code }).toEqual({
        reason,
        code: "datasource-unavailable",
      });
    }
    expect(await all(connection)).toHaveLength(4);
  }, 40_000);

  it("goes over a large dataset in parts, holding some of its names at a time", async () => {
    service.namesPerPage = 7;
    // In no order, as the service may keep them.
    const tables = Array.from({ length: 95 }, (_, index) => `t${(index * 37) % 95}`);
    service.projects["novi-test"] = {
      a: { tables: { first: { schema: id } } },
      many: { tables: Object.fromEntries(tables.map((name) => [name, { schema: id }])) },
    };
    const account = readServiceAccount(service.key());
    const rest = new Rest(
      { account, host: BIGQUERY, size: 1, port: service.port, plain: true },
      context(),
    );
    const catalog = new Catalog({
      rest,
      project: "novi-test",
      others: [],
      location: undefined,
      failure: (error) => error as NoviError,
      namesHeld: 10,
    });
    const listed = async (options: Parameters<Connection["introspect"]>[0] = {}) => {
      const found: IntrospectedTable[] = [];
      for await (const part of catalog.tables(options)) {
        expect(part.length).toBeLessThanOrEqual(10);
        found.push(...part);
      }
      return names(found);
    };
    const whole = ["a/first", ...[...tables].sort().map((name) => `many/${name}`)];
    expect(await listed()).toEqual(whole);
    // Ten at a time are ninety-five names in ten parts, each a pass over the list.
    const passes = service.seen.filter(
      (seen) => seen.path.endsWith("/many/tables") && seen.query.pageToken === undefined,
    );
    expect(passes).toHaveLength(10);
    expect(await listed({ after: { schema: "many", name: "t5" } })).toEqual(
      whole.filter((name) => name > "many/t5"),
    );
    rest.close();
  });

  it("stops when it is told to", async () => {
    service.projects["novi-test"] = { a: { tables: { t: { schema: id } } } };
    const connection = await connect();
    const controller = new AbortController();
    service.next((seen) => seen.path.endsWith("/tables/t"), { after: 5000 });
    const work = failure(all(connection, { signal: controller.signal }));
    await eventually(() => service.to(/\/tables\/t$/).length > 0);
    controller.abort();
    expect(await work).toMatchObject({ code: "query-cancelled" });
  });

  it("offers the form the datasets there are, and says which secrets it used", async () => {
    service.projects["novi-test"] = Object.fromEntries(
      ["sales", "sales_eu", "web", "Wholesales"].map((name) => [name, { tables: {} }]),
    );
    const driver = bigqueryDriver({ plainHttp: { port: service.port } });
    const held: string[] = [];
    const choices = await driver.listChoices?.({ key: service.key() }, context(), {
      list: "datasets",
      search: "SALES",
      limit: 2,
      signal: new AbortController().signal,
      heldSecret: (value) => held.push(value),
    });
    expect(choices).toEqual({ choices: ["Wholesales", "sales"], more: 1 });
    expect(held.some((value) => value.startsWith("ya29."))).toBe(true);
    expect(held.some((value) => value.includes("PRIVATE KEY"))).toBe(true);
  });
});

describe("testing the connection", () => {
  it("says where it runs, and what to grant where it may not", async () => {
    const connection = await connect();
    expect(await connection.test()).toEqual({ version: "Google BigQuery in US" });
    // Said only where it is a place BigQuery has.
    service.location = "somewhere; see https://example.com/help";
    const nowhere = await failure(connection.test());
    expect(nowhere.message).toMatch(/an answer Novi cannot read/);
    expect(everythingOf(nowhere)).not.toContain("example.com");
    service.location = "aws-us-east-1";
    expect(await connection.test()).toEqual({ version: "Google BigQuery in aws-us-east-1" });
    service.location = "US";
    service.next(isStart, {
      status: 403,
      body: JSON.stringify(
        refusalBody(
          403,
          "accessDenied",
          "Access Denied: Project novi-test: User does not have bigquery.jobs.create permission in project novi-test.",
        ),
      ),
    });
    const denied = await failure(connection.test());
    expect(denied.code).toBe("datasource-unavailable");
    expect(denied.message).toMatch(/BigQuery Job User/);
    const missing = await failure((await connect({ project: "no-such-project" })).test());
    expect(missing.code).toBe("datasource-unavailable");
    expect(missing.message).toContain("no-such-project");
    const other = await failure((await connect({ projects: "not-mine-1" })).test());
    expect(other.message).toContain("not-mine-1");
    // One Novi has no words for is shown in Google's.
    service.next((seen) => seen.path.endsWith("/datasets"), {
      status: 403,
      body: JSON.stringify(refusalBody(403, "newReason", "BigQuery API is disabled. Enable it.")),
    });
    expect((await failure(connection.test())).message).toMatch(/BigQuery API is disabled/);
  });
});

describe("sizes", () => {
  it("are rounded up, so a limit is never said to be smaller than what passes it", () => {
    expect(
      [10_485_760, 2 ** 30, 1.52 * 2 ** 30, 99.2 * 2 ** 30, 2 ** 40, 2.5 * 2 ** 40].map(
        readableBytes,
      ),
    ).toEqual(["10 MB", "1 GB", "1.6 GB", "100 GB", "1 TB", "2.5 TB"]);
  });
});

/** Rows as `collect` gives them, for the types the suite's fixture has on every engine. */
describe("a result as people see it", () => {
  it("keeps a whole number's digits, and says what a double could not hold", async () => {
    const connection = await connect();
    service.answers("SELECT mixed", {
      schema: [
        { name: "big", type: "INTEGER" },
        { name: "exact", type: "BIGNUMERIC" },
        { name: "ratio", type: "FLOAT" },
        { name: "at", type: "TIMESTAMP" },
      ],
      rows: [
        ["9007199254740993", "12345678901234567890.123", "NaN", "1710073800000000"],
        [null, null, null, null],
      ],
    });
    const handle = await connection.run(
      { kind: "sql", text: "SELECT mixed", params: [], kinds: [] },
      options(),
    );
    const result = await collect(handle, {
      maxRows: 10,
      maxBytes: 100_000,
      timeZone: "UTC",
      sourceTimeZone: "UTC",
    });
    const cell = (column: number, row: number) => {
      const data = result.columns[column]?.data;
      return data === undefined ? undefined : valueAt(data, row);
    };
    expect(cell(0, 0)).toBe("9007199254740993");
    // A result holds a decimal as a double, and says that it lost digits.
    expect(cell(1, 0)).toBe(Number("12345678901234567890.123"));
    expect(cell(3, 0)).toBe(1_710_073_800_000);
    expect([0, 1, 2, 3].map((column) => cell(column, 1))).toEqual([null, null, null, null]);
    expect(cell(2, 0)).toBeNull();
    expect(result.columns.map(({ lossy, nonFinite }) => [lossy, nonFinite])).toEqual([
      [undefined, undefined],
      [true, undefined],
      [undefined, true],
      [undefined, undefined],
    ]);
  });
});
