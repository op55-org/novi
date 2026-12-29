import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import {
  type FormValue,
  identifierSchema,
  isNoviError,
  type NoviError,
  type ParamKind,
} from "@novi/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_SLACK } from "../src/batch-bytes.ts";
import { type AskCatalog, listTables } from "../src/drivers/databricks/catalog.ts";
import {
  databricksBaseType,
  databricksReader,
  databricksTemporalStorage,
  databricksType,
} from "../src/drivers/databricks/types.ts";
import {
  type ConnectContextOptions,
  type Connection,
  collect,
  databricksDriver,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunOptions,
  type SqlParam,
  type StopOutcome,
} from "../src/index.ts";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  DatabricksStandin,
  type Interference,
  type Outcome,
  type SentStatement,
  TOKEN,
  WAREHOUSE,
  WORKSPACE,
} from "./support/databricks-standin.ts";
import { contextFor } from "./support/languages.ts";
import { pauses, putAway, shortMargin, waits } from "./support/quick-pauses.ts";
import { RecordingRoom } from "./support/room.ts";
import { valueAt } from "./support/values.ts";
import { written } from "./support/written.ts";

vi.mock("../src/drivers/databricks/pause.ts", async (original) =>
  (await import("./support/quick-pauses.ts")).quickPauses(await original()),
);
shortMargin();

/**
 * The Databricks driver against a stand-in for its API and for the cloud
 * storage its results are left in (`support/databricks-standin.ts`), which
 * refuses what the API's reference does not allow. None of it says how the
 * service itself behaves: that is the conformance suite's to find, on a
 * warehouse `NOVI_TEST_DATABRICKS_URL` names (`engines/databricks.ts`).
 */

const standin = new DatabricksStandin();
let connections: Connection[] = [];

beforeAll(async () => {
  await standin.start();
});
beforeEach(() => standin.reset());
afterEach(async () => {
  await putAway(connections);
  connections = [];
  expect(standin.broken).toEqual([]);
});
afterAll(() => standin.stop());

const settings = (extra: FormValue = {}): FormValue => ({
  host: `${WORKSPACE}:${standin.port}`,
  warehouse: WAREHOUSE,
  signIn: "token",
  token: TOKEN,
  caCertificate: standin.certificate.cert,
  ...extra,
});
const PRINCIPAL = { signIn: "principal", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };

/** A context in which every name leads to this machine, and the storage on it may be reached. */
const contextWith = (extra: ConnectContextOptions = {}) =>
  contextFor("databricks", {
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    allowedHosts: [WORKSPACE, "127.0.0.1"],
    ...extra,
  });

async function connect(extra: FormValue = {}, context = contextWith()): Promise<Connection> {
  const connection = await databricksDriver().connect(settings(extra), context);
  connections.push(connection);
  return connection;
}

let runs = 0;
const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
  runId: `0193a000-0000-7000-8000-${String(++runs).padStart(12, "0")}`,
  signal: new AbortController().signal,
  timeoutMs: 600_000,
  ...extra,
});
const sql = (text: string, params: SqlParam[] = [], kinds: ParamKind[] = []) => ({
  kind: "sql",
  text,
  params,
  kinds,
});
const LIMITS = { maxRows: 10_000, maxBytes: 10_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };

/** A statement's rows, as a result holds them. */
async function rowsOf(connection: Connection, text = "SELECT 1", extra: Partial<RunOptions> = {}) {
  const result = await collect(await connection.run(sql(text), options(extra)), LIMITS);
  const rows = Array.from({ length: result.rowCount }, (_, row) =>
    result.columns.map((column) => valueAt(column.data, row)),
  );
  return { rows, truncated: result.truncated, columns: result.columns };
}

/** The `NoviError` a promise rejects with. */
async function failure(work: Promise<unknown>): Promise<NoviError> {
  try {
    await work;
  } catch (error) {
    if (isNoviError(error)) return error;
    throw error;
  }
  throw new Error("Expected the work to fail.");
}

/**
 * Runs a statement that fails or runs out of time, and how its stops ended.
 * On a busy machine the time may pass before the statement is sent: its stop
 * is confirmed then, as nothing ran, and it is run again with twice the time.
 */
async function lingering(connection: Connection, timeoutMs = 300, text = "SELECT 1") {
  const taken = () => standin.statements.filter((sent) => sent.text.endsWith(`\n${text}`)).length;
  const before = taken();
  for (let limit = timeoutMs; ; limit *= 2) {
    const stops: Promise<StopOutcome>[] = [];
    const error = await failure(
      connection.run(
        sql(text),
        options({
          timeoutMs: limit,
          lingering: (stop) => {
            stops.push(stop);
          },
        }),
      ),
    );
    const outcomes = await Promise.all(stops);
    const sent = taken() > before || !outcomes.every(({ confirmed }) => confirmed);
    if (sent || error.code !== "query-timeout" || limit > 20_000) return { error, outcomes };
  }
}

const numbers = (count: number): [string][] =>
  Array.from({ length: count }, (_, index) => [String(index + 1)]);
const NUMBERS = [["n", "BIGINT"]] as const;

/** Waits until `done` holds, looking every few milliseconds. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** The header a sign-in of the service principal carries, after `Basic`. */
const BASIC = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");

/** Nothing an error says or holds may be a credential: what a person is sent, and all that a log could write. */
function holdsNoSecret(error: NoviError): void {
  const said = `${JSON.stringify(error.toBody())}${inspect(error, { depth: null })}${error.stack}`;
  for (const secret of [
    TOKEN,
    CLIENT_SECRET,
    BASIC.replace(/=+$/, ""),
    "of-the-principal",
    "of-a-link",
    "X-Signature",
  ]) {
    expect(said).not.toContain(secret);
  }
}

describe("Databricks' types", () => {
  it("are read by the names its catalog and its results give them", () => {
    const cases: [string, string, string, string | null][] = [
      ["int", "INT", "integer", null],
      ["bigint", "BIGINT", "integer", null],
      ["decimal(10, 2)", "DECIMAL(10,2)", "decimal", null],
      ["float", "FLOAT", "float", null],
      ["string", "STRING", "string", null],
      ["string collate UTF8_LCASE", "STRING COLLATE UTF8_LCASE", "string", null],
      ["varchar(20)", "VARCHAR(20)", "string", null],
      ["boolean", "BOOLEAN", "boolean", null],
      ["date", "DATE", "date", "date"],
      ["timestamp", "TIMESTAMP", "datetime", "instant"],
      ["timestamp_ntz", "TIMESTAMP_NTZ", "datetime", "local"],
      ["time(6)", "TIME(6)", "time", null],
      ["binary", "BINARY", "binary", null],
      ["array<int>", "array<int>", "json", null],
      ["struct<Total:decimal(10, 2)>", "struct<Total:decimal(10, 2)>", "json", null],
      ["map<string,int>", "map<string,int>", "json", null],
      ["variant", "VARIANT", "json", null],
      ["interval day to second", "INTERVAL DAY TO SECOND", "unknown", null],
      ["geography(4326)", "GEOGRAPHY(4326)", "unknown", null],
    ];
    for (const [given, type, base, storage] of cases) {
      expect({
        given,
        type: databricksType(given),
        base: databricksBaseType(databricksType(given)),
        storage: databricksTemporalStorage(databricksType(given)),
      }).toEqual({ given, type, base, storage });
    }
  });

  it("have values that travel exactly", () => {
    const read = (type: string, text: string) => databricksReader(type)(text);
    expect(read("BIGINT", "9223372036854775807")).toBe("9223372036854775807");
    expect(read("INT", "-42")).toBe(-42);
    expect(read("DECIMAL(38,18)", "0.100000000000000001")).toBe("0.100000000000000001");
    expect(read("DECIMAL(38,18)", "1E-18")).toBe("0.000000000000000001");
    expect(read("DOUBLE", "1.0E-5")).toBe(0.00001);
    expect(read("DOUBLE", "NaN")).toBeNaN();
    expect(read("FLOAT", "0.1")).toBe(Math.fround(0.1));
    expect(read("BOOLEAN", "true")).toBe(true);
    expect(read("BOOLEAN", "false")).toBe(false);
    expect(read("TIMESTAMP_NTZ", "2026-03-08T02:30:00.000Z")).toBe("2026-03-08T02:30:00.000");
    expect(read("TIMESTAMP", "2026-03-08T02:30:00.000Z")).toBe("2026-03-08T02:30:00.000Z");
    expect(read("TIMESTAMP", "2026-03-08 02:30:00-05:00")).toBe("2026-03-08 02:30:00-05:00");
    expect(read("BINARY", "AQI=")).toEqual({ byteLength: 2 });
    expect(read("array<int>", "[1,2]")).toBe("[1,2]");
  });

  it("have no value that is not written as one: text in its place is refused, not read", () => {
    const cases: [string, string[]][] = [
      ["BIGINT", ["", " ", "1.5", "1e3", "0x10", "one", "NaN"]],
      ["DECIMAL(38,2)", ["", ".", "1,5", "NaN", "1e999", "-"]],
      ["DOUBLE", ["", "1,5", "nan", "Inf", "0x10"]],
      ["FLOAT", ["", "Infinity1"]],
      ["BOOLEAN", ["", "whatever", "0", "yes", "true "]],
      ["DATE", ["", "2026-3-8", "08/03/2026", "2026-03-08 00:00:00"]],
      ["TIMESTAMP", ["", "2026-03-08", "now", "1767243600"]],
      ["TIMESTAMP_NTZ", ["", "2026-03-08", "2026-03-08 02:30:00+05:00"]],
      ["BINARY", ["AQI", "[1, 2]"]],
    ];
    for (const [type, texts] of cases) {
      for (const text of texts) {
        expect(() => databricksReader(type)(text), `${type} ${JSON.stringify(text)}`).toThrow(
          /cannot read/,
        );
      }
    }
  });
});

describe("Databricks' connection form", () => {
  const controls = databricksDriver().form.sections.flatMap((section) => section.controls);

  it("keeps every credential secret, and tucks away what few need", () => {
    const secret = controls.filter((control) => control.kind === "secret").map(({ key }) => key);
    expect(secret).toEqual(["clientSecret", "token", "caCertificate"]);
    const advanced = controls.filter((control) => control.advanced === true).map(({ key }) => key);
    expect(advanced).toEqual(["catalogs", "results", "caCertificate", "maxConnections"]);
  });

  it("reads the workspace's address and the warehouse's path however they were copied", async () => {
    const copied: FormValue[] = [
      { host: `https://${WORKSPACE}:${standin.port}/?o=123#sql` },
      { warehouse: `/sql/1.0/warehouses/${WAREHOUSE}` },
      { token: ` ${TOKEN}\n` },
    ];
    for (const extra of copied) {
      expect((await rowsOf(await connect(extra))).rows).toEqual([[1]]);
    }
  });

  it("takes certificates alone as the authority to trust, and shows nothing else it was given", async () => {
    const { cert, key } = standin.certificate;
    const body = key.split("\n")[1] ?? "";
    expect(body.length).toBeGreaterThan(40);
    // The server holds what is sent to it to the same before it stores it (`checkFormValue`).
    const control = controls.find((each) => each.key === "caCertificate");
    expect(control).toMatchObject({ kind: "secret", certificates: true });
    const cases: [string, RegExp][] = [
      [key, /holds a private key/],
      [`${cert}${key}`, /holds a private key/],
      // Without its marks a key is still nothing a certificate may be beside.
      [`${cert}\n${body}`, /certificates in PEM format and nothing else/],
      [body, /certificates in PEM format and nothing else/],
      ["ca.pem", /certificates in PEM format and nothing else/],
      [cert.replace(/(?:.+\n){4}(?=-----END)/, ""), /cannot read: it may have been cut short/],
    ];
    for (const [caCertificate, message] of cases) {
      const error = await failure(connect({ caCertificate }));
      expect(error).toMatchObject({
        code: "invalid-request",
        message: expect.stringMatching(message),
      });
      expect(JSON.stringify([error.message, error.details])).not.toContain(body);
    }
    expect(standin.requests).toEqual([]);
    // Several, however a file of them ends its lines.
    const several = `${cert}\n${cert}`.replaceAll("\n", "\r\n");
    expect((await rowsOf(await connect({ caCertificate: several }))).rows).toEqual([[1]]);
  });

  it("refuses settings that cannot be right, before anything is sent", async () => {
    const cases: [FormValue, RegExp][] = [
      [{ host: "" }, /address of the Databricks workspace/],
      [{ host: "http://dbc.example.com" }, /address as its browser shows it/],
      [{ warehouse: "my warehouse" }, /last part of the HTTP path/],
      [{ token: "" }, /Enter the access token/],
      [{ ...PRINCIPAL, clientId: "" }, /client ID/],
      [{ ...PRINCIPAL, clientSecret: "" }, /secret/],
      // Saved before the form refused them, or by blanks around them.
      [{ token: "QX7" }, /too short/],
      [{ ...PRINCIPAL, clientSecret: " Q7Z " }, /too short/],
    ];
    for (const [extra, message] of cases) {
      const error = await failure(connect(extra));
      expect(error).toMatchObject({
        code: "invalid-request",
        message: expect.stringMatching(message),
      });
    }
    expect(standin.requests).toEqual([]);
  });
});

describe("a Databricks statement", () => {
  it("is sent with its run's label, its values typed, and the rows it may answer", async () => {
    const connection = await connect();
    const id = options().runId;
    const handle = await connection.run(
      sql(
        "SELECT * FROM t WHERE a = :p1 AND b = :p2 AND c = :p3 AND d = :p4 AND e = :p5 AND f = :p6 AND g = :p7 AND h = :p8 AND i = :p9 AND j = CAST(:p10 AS DECIMAL(4,2))",
        [
          "it's",
          "America/New_York",
          42,
          1e300,
          true,
          "2026-01-02",
          "2026-01-02 03:04:05.678",
          "2026-01-02T03:04:05.678Z",
          null,
          "12.50",
        ],
        [
          "text",
          "zone",
          "integer",
          "number",
          "boolean",
          "date",
          "local",
          "instant",
          "date",
          "exact",
        ],
      ),
      options({ runId: id, maxRows: 2001 }),
    );
    await collect(handle, LIMITS);
    const [sent] = standin.statements as [SentStatement];
    // Found in the query history by the run, and no other statement begins the same.
    expect(sent.text.split("\n")[0]).toMatch(new RegExp(`^/\\* novi-run-${id} [0-9a-f]{16} \\*/$`));
    expect(sent).toMatchObject({
      disposition: "EXTERNAL_LINKS",
      rowLimit: 2001,
      byteLimit: undefined,
      parameters: [
        { name: "p1", type: "STRING", value: "it's" },
        { name: "p2", type: "STRING", value: "America/New_York" },
        { name: "p3", type: "BIGINT", value: "42" },
        { name: "p4", type: "DOUBLE", value: "1e+300" },
        { name: "p5", type: "BOOLEAN", value: "true" },
        { name: "p6", type: "DATE", value: "2026-01-02" },
        { name: "p7", type: "TIMESTAMP_NTZ", value: "2026-01-02 03:04:05.678" },
        { name: "p8", type: "TIMESTAMP", value: "2026-01-02T03:04:05.678Z" },
        // Missing, of its type.
        { name: "p9", type: "DATE" },
        { name: "p10", type: "STRING", value: "12.50" },
      ],
    });
    expect(handle.engineId).toBe(sent.id);
  });

  it("that does not only read is refused before it is sent", async () => {
    const connection = await connect();
    for (const text of [
      "INSERT INTO t VALUES (1)",
      "CREATE TABLE t (a INT)",
      "SET TIMEZONE = 'UTC'",
      "CALL system.cleanup()",
      "WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a",
      // Named like the statements that only read.
      "WITH values AS (SELECT 1) INSERT INTO t SELECT * FROM values",
      "WITH `select` (x) AS (SELECT 1), table AS (SELECT 2) MERGE INTO t USING table ON 1 = 1",
      "WITH values AS (SELECT 1) FROM values INSERT INTO t SELECT *",
      "FROM t INSERT INTO u SELECT *",
    ]) {
      expect(await failure(connection.run(sql(text), options())), text).toMatchObject({
        code: "invalid-query",
        message: expect.stringMatching(/only reads/),
      });
    }
    for (const text of [
      "SELECT 1; SELECT 2",
      // The raw string ends at its second quote, whatever comes before it.
      "SELECT r'\\'; DROP TABLE t; --'",
    ]) {
      expect(await failure(connection.run(sql(text), options())), text).toMatchObject({
        message: expect.stringMatching(/one statement at a time/),
      });
    }
    expect(standin.requests).toEqual([]);
    for (const text of [
      "WITH a (x) AS (SELECT 1), b AS (SELECT update FROM a) SELECT insert(x, 1, 1, '') FROM b;",
      "(SELECT 1) UNION (SELECT 2)",
      "SHOW TABLES IN main.sales",
      "DESCRIBE TABLE main.sales.orders",
      "SELECT ';' AS a, \";\" AS b, `x;y` FROM t -- ; the end",
    ]) {
      expect((await rowsOf(connection, text)).rows, text).toEqual([[1]]);
    }
  });

  it("holds no connection while it runs, and is asked for less and less often", async () => {
    const connection = await connect();
    standin.answer = () => ({ before: ["PENDING", "RUNNING", "RUNNING", "RUNNING"] });
    let [looks, idle] = [0, 0];
    const watch = setInterval(() => {
      looks += 1;
      if (standin.open === 0) idle += 1;
    }, 5);
    pauses.length = 0;
    await rowsOf(connection);
    clearInterval(watch);
    expect(standin.mostOpen).toBe(1);
    // No request is open but while it is answered.
    expect(idle / looks).toBeGreaterThan(0.8);
    expect(pauses).toEqual(waits(5, { first: 100, growth: 2, longest: 5000 }));
    // Started once, asked for until it ended.
    expect(standin.count("POST /api/2.0/sql/statements")).toBe(1);
    expect(standin.requests.filter((request) => /GET .*\/[\w-]+$/.test(request))).toHaveLength(5);
  });
});

describe("a Databricks result", () => {
  const everything: Outcome = {
    columns: [
      ["n", "BIGINT"],
      ["amount", "DECIMAL(38,2)"],
      ["ratio", "DOUBLE"],
      ["flag", "BOOLEAN"],
      ["day", "DATE"],
      ["at", "TIMESTAMP"],
      ["here", "TIMESTAMP_NTZ"],
      ["label", "STRING"],
      ["tags", "ARRAY<STRING>"],
      ["photo", "BINARY"],
    ],
    rows: [
      [
        "9223372036854775807",
        "123456789012345678901234567890.12",
        "Infinity",
        "true",
        "2026-03-08",
        "2026-03-08T07:30:00.000Z",
        "2026-03-08T02:30:00.000",
        'a "b" \\ [c]\n😀',
        '["x","y"]',
        "AQID",
      ],
      [null, null, null, null, null, null, null, null, null, null],
    ],
  };

  it("arrives part by part from storage, which is sent the link and no credential", async () => {
    const asked: string[] = [];
    const context = contextWith();
    const connection = await connect(
      {},
      {
        ...context,
        resolveHost: (host, port, rules) => {
          asked.push(`${host}:${port}`);
          return context.resolveHost(host, port, rules);
        },
      },
    );
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(25), partRows: 10 });
    const { rows, truncated } = await rowsOf(connection);
    expect(rows).toEqual(numbers(25).map(([n]) => [Number(n)]));
    expect(truncated).toBe(false);
    expect(standin.count("GET storage")).toBe(3);
    expect(standin.count("/result/chunks/")).toBe(2);
    // Every host was checked before it was reached, the storage's for each link.
    const storage = `127.0.0.1:${standin.storagePort}`;
    expect(new Set(asked)).toEqual(new Set([`${WORKSPACE}:${standin.port}`, storage]));
    expect(asked.filter((host) => host === storage)).toHaveLength(3);
  });

  it("holds each type's values, and says which it cannot hold, however it arrives", async () => {
    standin.answer = () => everything;
    for (const results of ["storage", "workspace"]) {
      for (const stateLast of [false, true]) {
        standin.stateLast = stateLast;
        const { rows, columns } = await rowsOf(await connect({ results }));
        expect(rows[0]).toEqual([
          "9223372036854775807",
          Number("123456789012345678901234567890.12"),
          null,
          true,
          Date.parse("2026-03-08"),
          Date.parse("2026-03-08T07:30:00Z"),
          Date.parse("2026-03-08T02:30:00Z"),
          'a "b" \\ [c]\n😀',
          '["x","y"]',
          "<3 bytes>",
        ]);
        expect(rows[1]).toEqual(rows[1]?.map(() => null));
        expect(columns.map(({ lossy }) => lossy === true).indexOf(true)).toBe(1);
        expect(columns[2]?.nonFinite).toBe(true);
        expect(columns.map(({ databaseType }) => databaseType)).toEqual(
          everything.columns?.map(([, type]) => type),
        );
      }
    }
  });

  it("arrives through the workspace alone where the data source is set so", async () => {
    const connection = await connect({ results: "workspace" });
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(25), partRows: 10 });
    expect((await rowsOf(connection)).rows).toHaveLength(25);
    expect(standin.count("storage")).toBe(0);
    expect(standin.count("/result/chunks/")).toBe(2);
    const [sent] = standin.statements as [SentStatement];
    expect(sent.disposition).toBe("INLINE");
    // Below what fails a statement there.
    expect(sent.byteLimit).toBeLessThan(25 * 1024 * 1024);
  });

  it("without rows is complete and has its columns", async () => {
    standin.answer = () => ({ columns: NUMBERS, rows: [] });
    for (const results of ["storage", "workspace"]) {
      const { rows, truncated, columns } = await rowsOf(await connect({ results }));
      expect({ rows, truncated, names: columns.map(({ name }) => name) }).toEqual({
        rows: [],
        truncated: false,
        names: ["n"],
      });
    }
  });

  it("says what cut it: the rows asked for, or the service's own limit", async () => {
    const connection = await connect();
    const ended = async (maxRows: number | undefined) => {
      const { batches } = await connection.run(sql("SELECT 1"), options({ maxRows }));
      const iterator = batches[Symbol.asyncIterator]();
      let count = 0;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return { count, end: next.value };
        count += next.value.length;
      }
    };
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(5) });
    expect(await ended(3)).toEqual({ count: 3, end: { complete: false, cut: "rows" } });
    expect(await ended(5)).toEqual({ count: 5, end: { complete: true } });
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(5), manifest: { truncated: true } });
    expect(await ended(undefined)).toEqual({ count: 5, end: { complete: false, cut: "bytes" } });
  });

  it("that ends before its end is an error, never a short answer", async () => {
    const connection = await connect();
    const answer: Outcome = { columns: NUMBERS, rows: numbers(1000), partRows: 500 };
    const message = expect.stringMatching(/before its end|cannot read/);
    standin.answer = () => answer;
    // A connection that breaks; a body that ends early by itself; one that is no rows at all.
    for (const interference of [
      { cutAt: 700 },
      { instead: '[["1"],["2"' },
      { instead: "[]" },
      { instead: "<html></html>" },
      { instead: '[["1","2"]]' },
    ]) {
      standin.interfere = ({ server, earlier }) =>
        server === "storage" && earlier % 2 === 1 ? interference : undefined;
      const error = await failure(rowsOf(connection));
      expect(error, JSON.stringify(interference)).toMatchObject({ code: "query-failed", message });
    }
    standin.interfere = () => undefined;
    const manifest = { total_row_count: 1001, chunks: undefined };
    standin.answer = () => ({ ...answer, manifest });
    expect(await failure(rowsOf(connection))).toMatchObject({ code: "query-failed", message });
  });

  it("is made of the parts asked for, each where it says and as long as it says", async () => {
    const parts: Outcome = { columns: NUMBERS, rows: numbers(4), partRows: 2 };
    /** What a part says of itself, apart from what it is. */
    const cases: [string, Record<string, unknown>][] = [
      ["the part before it again", { chunk_index: 0, row_offset: 0 }],
      ["another place", { row_offset: 1 }],
      ["the part before's place", { row_offset: 0 }],
      ["more rows than it has", { row_count: 3 }],
      ["fewer rows than it has", { row_count: 1 }],
      ["no place", { row_offset: undefined }],
      ["a count that is none", { row_count: "" }],
      ["a part after the last", { next_chunk_index: 2 }],
    ];
    for (const results of ["workspace", "storage"]) {
      const connection = await connect({ results });
      standin.answer = () => parts;
      standin.part = undefined;
      expect((await rowsOf(connection)).rows).toEqual([[1], [2], [3], [4]]);
      for (const [name, says] of cases) {
        standin.part = (place) => (place.chunk_index === 1 ? { ...place, ...says } : place);
        const error = await failure(rowsOf(connection));
        expect(error, `${results}: ${name}`).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(/not this query's|before its end|cannot read/),
        });
      }
    }
    // The rows of the first part, handed over as the second's: as many as were counted.
    standin.part = undefined;
    const connection = await connect({ results: "workspace" });
    standin.interfere = ({ path }) =>
      path.endsWith("/result/chunks/1")
        ? {
            instead: JSON.stringify({
              chunk_index: 0,
              row_offset: 0,
              row_count: 2,
              data_array: [["1"], ["2"]],
              next_chunk_index: 1,
            }),
          }
        : undefined;
    expect((await failure(rowsOf(connection))).message).toMatch(/not this query's/);
  });

  it("has the parts its manifest lists, each where that says it stands", async () => {
    const [one, two] = [
      { chunk_index: 0, row_offset: 0, row_count: 1 },
      { chunk_index: 1, row_offset: 1, row_count: 2 },
    ];
    const of = (chunks: unknown): Outcome => ({
      columns: NUMBERS,
      rows: numbers(3),
      partRows: 2,
      manifest: { chunks },
    });
    for (const results of ["workspace", "storage"]) {
      const connection = await connect({ results });
      // Of one row and of two, as it says, and handed over as two and one: as many in all, one of
      // them twice.
      standin.answer = () => of([one, two]);
      standin.rewrite = (body) => body.replace('[["3"]]', '[["2"]]');
      expect(await failure(rowsOf(connection)), results).toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(/not this query's/),
      });
      standin.rewrite = undefined;
      // A list that does not make up the result it is of.
      for (const chunks of [
        [],
        [{ ...one, row_count: 3 }],
        [one, one],
        [one, { ...two, row_offset: 2 }],
        [one, { ...two, row_count: 1 }],
        [one, two, { chunk_index: 2, row_offset: 3, row_count: 0 }],
        [one, { ...two, row_count: undefined }],
        [{ ...one, next_chunk_index: 0 }, two],
        "none",
      ]) {
        standin.answer = () => of(chunks);
        expect(await failure(rowsOf(connection)), JSON.stringify(chunks)).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(/cannot read/),
        });
      }
      // As they stand in the result, however they are listed; one that lists none is held to its
      // counts, and to what each part says of itself.
      const right = [
        { chunk_index: 1, row_offset: 2, row_count: "1" },
        { chunk_index: 0, row_offset: 0, row_count: 2, next_chunk_index: 1 },
      ];
      for (const chunks of [right, undefined]) {
        standin.answer = () => of(chunks);
        expect((await rowsOf(connection)).rows).toEqual([[1], [2], [3]]);
      }
    }
  });

  it("of no rows is one only where all it says of its part is that", async () => {
    const zero = { chunk_index: 0, row_offset: 0, row_count: 0 };
    const listed = { total_chunk_count: 1, total_row_count: 0, chunks: [zero] };
    for (const results of ["workspace", "storage"]) {
      const connection = await connect({ results });
      const given = (result: object, manifest: Record<string, unknown> = listed) => {
        standin.answer = () => ({ columns: NUMBERS, rows: [], manifest });
        standin.rewrite = (body) =>
          body.replace('"result":{}', `"result":${JSON.stringify(result)}`);
        return rowsOf(connection);
      };
      // By the way that reads no link, a part the manifest only counts, and none.
      if (results === "workspace") {
        for (const manifest of [{ ...listed, chunks: undefined }, { total_chunk_count: 0 }]) {
          expect((await given({}, manifest)).rows).toEqual([]);
          expect(await failure(given({ row_count: 1 }, manifest))).toMatchObject({
            code: "query-failed",
            message: expect.stringMatching(/not this query's/),
          });
        }
      }
      const rows = { data_array: [] };
      // What is not said is no contradiction.
      for (const result of [
        {},
        zero,
        rows,
        { ...zero, ...rows },
        { ...rows, row_count: "0" },
        { ...rows, chunk_index: 0 },
      ]) {
        expect((await given(result)).rows, JSON.stringify(result)).toEqual([]);
      }
      for (const wrong of [
        { ...zero, row_count: 1 },
        { ...zero, row_offset: 1 },
        { ...zero, chunk_index: 1 },
        { ...zero, next_chunk_index: 1 },
        { row_count: 1 },
        { row_offset: 0, row_count: "1" },
      ]) {
        for (const result of [wrong, { ...wrong, ...rows }]) {
          expect(await failure(given(result)), JSON.stringify(result)).toMatchObject({
            code: "query-failed",
            message: expect.stringMatching(/not this query's/),
          });
        }
      }
      expect(await failure(given({ ...zero, row_count: "one" }))).toMatchObject({
        message: expect.stringMatching(/cannot read/),
      });
    }
  });

  it("is not contradicted by anything that comes after what said it succeeded", async () => {
    const schema = {
      column_count: 1,
      columns: [{ name: "n", position: 0, type_text: "BIGINT" }],
    };
    const chunks = [
      { chunk_index: 0, row_offset: 0, row_count: 2 },
      { chunk_index: 1, row_offset: 2, row_count: 2 },
    ];
    const whole = {
      format: "JSON_ARRAY",
      schema,
      total_chunk_count: 2,
      chunks,
      total_row_count: 4,
      truncated: false,
    };
    const error = { error_code: "UNKNOWN", message: "Lost an executor." };
    const other: object[] = [
      { statement_id: "01ef9999" },
      { status: { state: "FAILED", error } },
      { status: { state: "SUCCEEDED", error } },
      { status: { state: "RUNNING" } },
      { status: { state: "OTHER" } },
      ...[
        { total_chunk_count: 3 },
        { total_row_count: 5 },
        { total_row_count: "" },
        { truncated: true },
        { format: "CSV" },
        { schema: { ...schema, columns: [{ ...schema.columns[0], name: "m" }] } },
        { chunks: chunks.slice(0, 1) },
        {
          chunks: [
            { ...chunks[0], row_count: 1 },
            { ...chunks[1], row_offset: 1, row_count: 3 },
          ],
        },
      ].map((manifest) => ({ manifest })),
    ];
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(4), partRows: 2 });
    type Said = Record<string, unknown> & { external_links?: Record<string, unknown>[] };
    for (const results of ["workspace", "storage"]) {
      const connection = await connect({ results });
      /** Puts `more` beside a part, or in the link to it, wherever a part is given. */
      const adding = (more: object, part: number, inLink: boolean) => (body: string) => {
        const answer = JSON.parse(body) as Said & { result?: Said };
        const holder = Array.isArray(answer) ? undefined : (answer.result ?? answer);
        const at = holder?.chunk_index ?? holder?.external_links?.[0]?.chunk_index;
        if (holder === undefined || at !== part) return body;
        Object.assign(inLink ? (holder.external_links?.[0] ?? {}) : holder, more);
        return JSON.stringify(answer);
      };
      for (const part of [0, 1]) {
        for (const inLink of results === "storage" ? [false, true] : [false]) {
          const where = `${results}, part ${part}, ${inLink ? "its link" : "beside it"}`;
          for (const more of part === 1 ? other : other.slice(0, 2)) {
            standin.rewrite = adding(more, part, inLink);
            expect(
              await failure(rowsOf(connection)),
              `${where}: ${JSON.stringify(more)}`,
            ).toMatchObject({
              code: "query-failed",
              message: expect.stringMatching(/not this query's|cannot read/),
            });
          }
          // One that says the same again contradicts nothing.
          const own = () => standin.statements.at(-1)?.id;
          standin.rewrite = (body) =>
            adding(
              { statement_id: own(), status: { state: "SUCCEEDED" }, manifest: whole },
              part,
              inLink,
            )(body);
          expect((await rowsOf(connection)).rows, where).toEqual([[1], [2], [3], [4]]);
        }
      }
      standin.rewrite = undefined;
    }
    // Of no rows too, and of one part linked twice.
    const connection = await connect();
    standin.answer = () => ({ columns: NUMBERS, rows: [] });
    for (const result of [{ statement_id: "01ef9999" }, { status: { state: "FAILED", error } }]) {
      standin.rewrite = (body) => body.replace('"result":{}', `"result":${JSON.stringify(result)}`);
      for (const each of [connection, await connect({ results: "workspace" })]) {
        await expect(rowsOf(each), JSON.stringify(result)).rejects.toThrow(/not this query's/);
      }
    }
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(2) });
    standin.rewrite = (body) =>
      body.replace(/"external_links":\[(.*)\]/, '"external_links":[$1,$1]');
    await expect(rowsOf(connection)).rejects.toThrow(/not this query's/);
  });

  it("is the statement's it was asked for, and only of one that succeeded to its last word", async () => {
    const connection = await connect({ results: "workspace" });
    standin.answer = () => ({ columns: NUMBERS, rows: [["77"]] });
    const { rows } = await rowsOf(connection);
    expect(rows).toEqual([[77]]);
    /** An answer whose first rows come before it says whose they are, and how the statement ended. */
    const answer = (id: string, status: object, extra: object = {}) =>
      JSON.stringify({
        manifest: {
          format: "JSON_ARRAY",
          schema: { column_count: 1, columns: [{ name: "n", position: 0, type_text: "INT" }] },
          total_chunk_count: 1,
          total_row_count: 1,
          truncated: false,
        },
        result: { chunk_index: 0, row_offset: 0, row_count: 1, data_array: [["77"]] },
        statement_id: id,
        status,
        ...extra,
      });
    const own = () => standin.statements.at(-1)?.id ?? "";
    const failed = {
      state: "FAILED",
      error: { error_code: "UNKNOWN", message: "Lost an executor." },
    };
    const cases: [string, () => string, RegExp][] = [
      ["another statement", () => answer("01ef9999", { state: "SUCCEEDED" }), /not this query's/],
      ["one that failed after its rows", () => answer(own(), failed), /could not run this query/],
      ["one still running", () => answer(own(), { state: "RUNNING" }), /cannot read/],
      ["a state there is not", () => answer(own(), { state: "OTHER" }), /cannot read/],
      ["no state", () => answer(own(), {}), /cannot read/],
      [
        "one that succeeded with an error",
        () => answer(own(), { state: "SUCCEEDED", error: "Lost an executor." }),
        /cannot read/,
      ],
      [
        "other counts after the rows",
        () =>
          answer(own(), { state: "SUCCEEDED" }).replace(/\}$/, "") +
          `,"manifest":${JSON.stringify({
            format: "JSON_ARRAY",
            schema: { column_count: 1, columns: [{ name: "n", position: 0, type_text: "INT" }] },
            total_chunk_count: 2,
            total_row_count: 2,
            truncated: false,
          })}}`,
        /cannot read/,
      ],
    ];
    for (const [name, instead, message] of cases) {
      standin.interfere = ({ method, path }) =>
        method === "GET" && path.endsWith(own()) ? { instead: instead() } : undefined;
      const error = await failure(rowsOf(connection));
      expect(error, name).toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(message),
      });
    }
    expect(await sayingOf(() => answer(own(), failed))).toBe("Lost an executor.");

    // The state alone, of another statement.
    standin.interfere = ({ method }) =>
      method === "GET"
        ? { instead: JSON.stringify({ statement_id: "01ef9999", status: { state: "RUNNING" } }) }
        : undefined;
    expect((await failure(rowsOf(connection))).message).toMatch(/not this query's/);

    /** What the database itself said, of a run answered so. */
    async function sayingOf(instead: () => string) {
      standin.interfere = ({ method }) => (method === "GET" ? { instead: instead() } : undefined);
      return (await failure(rowsOf(connection))).details?.databaseMessage;
    }
  });

  it("says what it is in full: its counts, its columns in their order, and whether it was cut", async () => {
    const connection = await connect();
    for (const manifest of [
      { total_row_count: undefined },
      { total_row_count: "" },
      { total_chunk_count: undefined },
      { total_chunk_count: 0 },
      { truncated: undefined },
      { truncated: "false" },
      { format: "CSV" },
      { schema: { column_count: 2, columns: [{ name: "n", position: 0, type_text: "BIGINT" }] } },
      { schema: { column_count: 1, columns: [{ name: "n", position: 1, type_text: "BIGINT" }] } },
      { schema: { column_count: 1, columns: [{ name: "n", type_text: "BIGINT" }] } },
    ]) {
      standin.answer = () => ({ columns: NUMBERS, rows: numbers(1), manifest });
      expect(await failure(rowsOf(connection)), JSON.stringify(manifest)).toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(/cannot read/),
      });
    }
    // As the rows hold them, however they are listed; counts of 64 bits may be digits.
    standin.answer = () => ({
      columns: [
        ["a", "BIGINT"],
        ["b", "STRING"],
      ],
      rows: [["1", "x"]],
      manifest: {
        total_row_count: "1",
        schema: {
          column_count: 2,
          columns: [
            { name: "b", position: 1, type_text: "STRING" },
            { name: "a", position: 0, type_text: "BIGINT" },
          ],
        },
      },
    });
    const { rows, columns } = await rowsOf(connection);
    expect(rows).toEqual([[1, "x"]]);
    expect(columns.map(({ name }) => name)).toEqual(["a", "b"]);
  });

  it("is JSON to its last byte, in what Novi reads past as in what it reads", async () => {
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(4), partRows: 2 });
    /** Each a piece of an answer, and what stands there instead. */
    const state: [string, string | RegExp, string][] = [
      ["a comma missing in what is not read", /"truncated":/, '"note":{"a":1 "b":2},"truncated":'],
      ["a word there is not", /"truncated":/, '"note":tru,"truncated":'],
      ["a comma missing before what is not read", /("truncated": ?false)/, '$1 "note":1'],
      ["a second document", /$/, "{}"],
      ["something said twice", /"truncated":/, '"truncated":true,"truncated":'],
    ];
    const cases: Record<string, [string, string | RegExp, string][]> = {
      workspace: [
        ["one before a part's rows", '{"chunk_index":1', '{"note":[1 2],"chunk_index":1'],
        ["one after them", '[["3"],["4"]]}', '[["3"],["4"]],"note":[1 2]}'],
        ["a part's place said twice", '{"chunk_index":1', '{"chunk_index":0,"chunk_index":1'],
        ["a comma missing after them", '[["3"],["4"]]}', '[["3"],["4"]] "error":{}}'],
        ["a row that is none", '[["3"],["4"]]', '[["3" ""],["4"]]'],
        ["a comma too many in one", '[["3"],["4"]]', '[["3",],["4"]]'],
        ["an end too many", '[["3"],["4"]]}', '[["3"],["4"]]}}'],
      ],
      storage: [
        ["one beside a part's link", '{"external_links":', '{"note":[1 2],"external_links":'],
        ["one after it", /(\}\])\}$/, '$1,"note":[1 2]}'],
        ["links given twice", '{"external_links":', '{"external_links":[],"external_links":'],
        ["a comma missing after it", /(\}\])\}$/, '$1 "error":{}}'],
        ["a row that is none", '[["3"],["4"]]', '[["3" ""],["4"]]'],
        ["something after the rows", '[["3"],["4"]]', '[["3"],["4"]] x'],
        ["rows after the rows", '[["3"],["4"]]', '[["3"],["4"]][["5"]]'],
        ["no end", '[["3"],["4"]]', '[["3"],["4"]'],
      ],
    };
    for (const [results, changes] of Object.entries(cases)) {
      const connection = await connect({ results });
      for (const stateLast of [false, true]) {
        standin.stateLast = stateLast;
        // Only the answer for the state is written another way with its state last.
        for (const [name, found, instead] of stateLast ? state : [...state, ...changes]) {
          standin.rewrite = (body) =>
            body.includes("PENDING") ? body : body.replace(found, instead);
          const error = await failure(rowsOf(connection));
          expect(error, `${results}, ${stateLast}: ${name}`).toMatchObject({
            code: "query-failed",
            message: expect.stringMatching(/cannot read|before its end/),
          });
        }
        standin.rewrite = undefined;
        expect((await rowsOf(connection)).rows).toEqual([[1], [2], [3], [4]]);
      }
    }
  });

  it("is never read twice in part, wherever a part says the next is", async () => {
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(6), partRows: 2 });
    for (const results of ["workspace", "storage"]) {
      const connection = await connect({ results });
      /** The parts asked for of the statement sent last. */
      const asked = () => {
        const id = standin.statements.at(-1)?.id;
        const parts = standin.requests.filter((request) =>
          request.includes(`${id}/result/chunks/`),
        );
        return parts.map((request) => Number(request.split("/").at(-1)));
      };
      for (const [at, next] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [2, 0],
        [2, 1],
      ]) {
        standin.part = (place) =>
          place.chunk_index === at ? { ...place, next_chunk_index: next } : place;
        const error = await failure(rowsOf(connection));
        expect(error, `${results}: ${at} to ${next}`).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(/not this query's/),
        });
        expect(new Set(asked()).size, `${results}: ${at} to ${next}`).toBe(asked().length);
      }
      // The path it gives beside the number is not followed, wherever it leads.
      for (const path of ["01ef0001-5124-1922/result/chunks/0", "01ef9999/result/chunks/1"]) {
        standin.part = (place) => ({
          ...place,
          next_chunk_internal_link: `/api/2.0/sql/statements/${path}`,
        });
        expect((await rowsOf(connection)).rows).toEqual(numbers(6).map(([n]) => [Number(n)]));
        expect(asked()).toEqual([1, 2]);
      }
      standin.part = undefined;
    }
  });

  it("is not read from what a link led to before, however it was signed", async () => {
    const connection = await connect();
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(4), partRows: 2 });
    const given: string[] = [];
    const leadBack = (to: number) => {
      given.length = 0;
      standin.link = (url) => {
        given.push(url);
        // The second part's, which holds as many rows as the first.
        return url.includes(Buffer.from("part 1").toString("hex")) ? (given[to] ?? "") : url;
      };
    };
    const refused = { code: "query-failed", message: expect.stringMatching(/not this query's/) };
    leadBack(0);
    expect(await failure(rowsOf(connection))).toMatchObject(refused);
    // Signed twice, since the first link had too little time left; the second part has that one.
    standin.linkMs = 5000;
    leadBack(0);
    const asked = standin.count("GET storage");
    expect(await failure(rowsOf(connection))).toMatchObject(refused);
    expect(given[1]?.split("?")[0]).toBe(given[0]?.split("?")[0]);
    expect(given[1]).not.toBe(given[0]);
    expect(standin.count("GET storage") - asked).toBe(1);
  });

  it("has the columns it began with, in every part", async () => {
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(4), partRows: 2 });
    const cannotRead = /cannot read/;
    for (const results of ["workspace", "storage"]) {
      const connection = await connect({ results });
      for (const rows of ['[["3","x"],["4","y"]]', "[[],[]]", '[["3"],["x"]]', '[["3"],[4]]']) {
        standin.rewrite = (body) => body.replace('[["3"],["4"]]', rows);
        expect(await failure(rowsOf(connection)), `${results}: ${rows}`).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(cannotRead),
        });
      }
      // A part has no columns to name, and one that does is held to them.
      const says = (columns: object[]) => {
        const schema = JSON.stringify({ column_count: columns.length, columns });
        const beside = results === "workspace" ? '{"chunk_index":1' : '{"external_links":';
        standin.rewrite = (body) =>
          body.replace(beside, `{"manifest":{"schema":${schema}},${beside.slice(1)}`);
      };
      const own = { name: "n", position: 0, type_text: "bigint" };
      for (const other of [
        [{ ...own, name: "m" }],
        [{ ...own, type_text: "STRING" }],
        [own, { ...own, position: 1 }],
      ]) {
        says(other);
        expect(await failure(rowsOf(connection)), JSON.stringify(other)).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(/not this query's/),
        });
      }
      says([own]);
      expect((await rowsOf(connection)).rows).toHaveLength(4);
      standin.rewrite = undefined;
    }
  });

  it("is of no other statement, whichever answer names one", async () => {
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(4), partRows: 2 });
    for (const [results, beside] of [
      ["workspace", '{"chunk_index":1'],
      ["storage", '{"external_links":'],
    ] as const) {
      const connection = await connect({ results });
      const own = () => standin.statements.at(-1)?.id ?? "";
      const named = (id: () => string): ((body: string) => string)[] => [
        // The answer for its state, what it says of the first part, and the answer for the second.
        (body) => (body.includes("PENDING") ? body : body.replace(own(), id())),
        (body) => body.replace('"result":{', `"result":{"statement_id":"${id()}",`),
        (body) => body.replace(beside, `{"statement_id":"${id()}",${beside.slice(1)}`),
      ];
      for (const [index, rewrite] of named(() => "01ef9999-5124-1922").entries()) {
        standin.rewrite = rewrite;
        expect(await failure(rowsOf(connection)), `${results}: ${index}`).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(/not this query's/),
        });
      }
      for (const rewrite of named(own)) {
        standin.rewrite = rewrite;
        expect((await rowsOf(connection)).rows).toHaveLength(4);
      }
      standin.rewrite = undefined;
    }
  });

  it("is no list of rows where one is not a comma apart from the next", async () => {
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(2) });
    for (const results of ["storage", "workspace"]) {
      const connection = await connect({ results });
      for (const rows of ['[["1"]["2"]]', '[["1"],,["2"]]', '[["1"],["2"],]', '[,["1"],["2"]]']) {
        standin.rewrite = (body) => body.replace('[["1"],["2"]]', rows);
        expect(await failure(rowsOf(connection)), `${results} ${rows}`).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(/cannot read/),
        });
      }
      standin.rewrite = undefined;
      expect((await rowsOf(connection)).rows).toEqual([[1], [2]]);
    }
  });

  it("is asked for with a ceiling the service holds, well past what the run reads", async () => {
    const mib = 1024 * 1024;
    for (const [results, maxBytes, ceiling] of [
      ["storage", 4096, 16 * mib + 4 * 4096],
      ["storage", undefined, undefined],
      ["workspace", 4096, 16 * mib + 4 * 4096],
      // Past 25 MiB the service would fail the statement.
      ["workspace", 100 * mib, 24 * mib],
      ["workspace", undefined, 24 * mib],
    ] as const) {
      await rowsOf(await connect({ results }), "SELECT 1", { maxBytes });
      expect(standin.statements.at(-1)?.byteLimit, `${results} ${maxBytes}`).toBe(ceiling);
    }
  });

  it("is held to its run's limits and room, and read no further past them", async () => {
    const connection = await connect();
    const wide = (width: number): [string][] =>
      Array.from({ length: 20 }, () => ["x".repeat(width)]);
    const read = async (rows: [string][], extra: Partial<RunOptions>) => {
      standin.answer = () => ({ columns: [["label", "STRING"]], rows, partRows: 5 });
      const handle = await connection.run(sql("SELECT 1"), options(extra));
      return collect(handle, { ...LIMITS, maxBytes: extra.maxBytes ?? LIMITS.maxBytes });
    };
    const cut = await read(wide(1000), { maxBytes: 2500 });
    expect(cut).toMatchObject({ rowCount: 2, truncated: true });
    expect(standin.count("GET storage")).toBe(1);
    // A row larger than may be read is not taken in at all.
    const large = await read(wide(READ_SLACK * 3), { maxBytes: 1000 });
    expect(large).toMatchObject({ rowCount: 0, truncated: true });
    // Counted as it is read, and given back as it is handed over.
    const room = new RecordingRoom(READ_SLACK * 4);
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(5000), partRows: 1000 });
    const handle = await connection.run(sql("SELECT 1"), options({ room }));
    const result = await collect(handle, { ...LIMITS, room });
    expect(result.rowCount).toBe(5000);
    expect(room.early).toBe(0);
    expect(room.readied).toBe(1);
    expect(handle.readAhead()).toEqual({ rows: 0, bytes: 0 });
  });

  it("asks for a link again where the one it has expired or was not answered, once", async () => {
    const connection = await connect();
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(4), partRows: 2 });
    // Given with the state, and expired by the time it is used.
    standin.linkMs = 1000;
    expect((await rowsOf(connection)).rows).toHaveLength(4);
    expect(standin.requests.filter((each) => each.endsWith("/chunks/0"))).toHaveLength(1);
    standin.linkMs = 15 * 60_000;
    standin.interfere = ({ server, earlier }) =>
      server === "storage" && earlier === 2 ? { status: 403, body: "<Error/>" } : undefined;
    expect((await rowsOf(connection)).rows).toHaveLength(4);
    // Storage that is too busy is asked again a moment later.
    const asked = standin.count("GET storage");
    standin.interfere = ({ server, earlier }) =>
      server === "storage" && earlier === asked ? { status: 503, body: "<Error/>" } : undefined;
    expect((await rowsOf(connection)).rows).toHaveLength(4);
    expect(standin.count("GET storage") - asked).toBe(3);
    standin.interfere = ({ server }) =>
      server === "storage" ? { status: 403, body: "<Error/>" } : undefined;
    const before = standin.count("GET storage");
    const error = await failure(rowsOf(connection));
    expect(standin.count("GET storage") - before).toBe(2);
    expect(error).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/cloud storage at 127\.0\.0\.1, which answered 403/),
    });
    holdsNoSecret(error);
  });

  it("is not fetched from a host the operator does not allow, nor by a link that leads elsewhere", async () => {
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(1) });
    const refused = await failure(
      rowsOf(await connect({}, contextWith({ allowedHosts: [WORKSPACE] }))),
    );
    expect(refused).toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(
        /cloud storage at 127\.0\.0\.1\..*NOVI_ALLOWED_HOSTS.*through the workspace/,
      ),
    });
    holdsNoSecret(refused);
    const connection = await connect();
    const links: ((url: string) => string)[] = [
      (url) => url.replace("https:", "http:"),
      (url) => url.replace("127.0.0.1", "169.254.169.254"),
      // A name that leads to this machine, which no service may name.
      (url) => url.replace("127.0.0.1", WORKSPACE),
      () => "file:///etc/passwd",
      () => "not a link",
    ];
    for (const link of links) {
      standin.link = link;
      holdsNoSecret(await failure(rowsOf(connection)));
    }
    standin.link = (url) => url;
    standin.interfere = ({ server }) =>
      server === "storage"
        ? { status: 302, headers: { Location: `https://127.0.0.1:${standin.port}/` } }
        : undefined;
    const before = standin.count("GET storage");
    await failure(rowsOf(connection));
    // The one request that was answered with a redirect; nothing followed it.
    expect(standin.count("GET storage") - before).toBe(1);
    expect(standin.count("GET /")).toBe(standin.count("GET /api/2.0/sql/statements/"));
  });

  it("is refused where a time does not say its offset, and nothing is asked to guess it", async () => {
    // One place for a statement and one connection: nothing else could be asked while a row waits.
    const connection = await connect({ maxConnections: 1 });
    const read = async (type: string, text: string | null) => {
      standin.answer = () => ({ columns: [["at", type]], rows: [[text]] });
      return (await rowsOf(connection)).rows[0]?.[0];
    };
    const at = Date.parse("2026-03-08T07:30:00Z");
    for (const type of ["TIMESTAMP", "TIMESTAMP_LTZ"]) {
      expect(await read(type, "2026-03-08T07:30:00.000Z")).toBe(at);
      expect(await read(type, "2026-03-08 02:30:00-05:00")).toBe(at);
      expect(await read(type, null)).toBeNull();
      expect(await failure(read(type, "2026-03-08 07:30:00"))).toMatchObject({
        code: "unsupported",
        message: expect.stringMatching(/without its offset.*date_format/),
      });
    }
    // A clock's reading, with no zone to know.
    expect(await read("TIMESTAMP_NTZ", "2026-03-08 07:30:00")).toBe(at);
    expect(standin.statements.every(({ text }) => text.endsWith("\nSELECT 1"))).toBe(true);
  });
});

describe("stopping a Databricks statement", () => {
  /** Runs a statement and stops it once `when` holds; how the run and the stop ended. */
  async function stopped(
    connection: Connection,
    when: () => boolean,
  ): Promise<{ error: NoviError; ms: number; stops: Promise<StopOutcome>[] }> {
    const controller = new AbortController();
    const stops: Promise<StopOutcome>[] = [];
    const work = failure(
      connection.run(
        sql("SELECT 1"),
        options({
          signal: controller.signal,
          lingering: (stop) => {
            stops.push(stop);
          },
        }),
      ),
    );
    await until(when);
    const from = Date.now();
    controller.abort();
    const error = await work;
    return { error, ms: Date.now() - from, stops };
  }

  it("answers at once, and is confirmed by the state the service then says", async () => {
    standin.answer = () => ({ before: ["RUNNING"], forever: true });
    const connection = await connect();
    const { error, ms, stops } = await stopped(connection, () => standin.count("GET ") > 0);
    expect(error.code).toBe("query-cancelled");
    expect(ms).toBeLessThan(500);
    expect(await Promise.all(stops)).toEqual([{ confirmed: true }]);
    expect(standin.count("/cancel")).toBe(1);
    expect(standin.cancelled(standin.statements[0]?.id ?? "")).toBe(true);
  });

  it("reaches a statement whose start had not been answered yet", async () => {
    standin.answer = () => ({ before: ["RUNNING"], forever: true });
    standin.interfere = ({ path, method }) =>
      method === "POST" && path.endsWith("/statements") ? { late: 300 } : undefined;
    const connection = await connect();
    const { error, ms, stops } = await stopped(connection, () => standin.statements.length > 0);
    expect(error.code).toBe("query-cancelled");
    expect(ms).toBeLessThan(200);
    expect(await Promise.all(stops)).toEqual([{ confirmed: true }]);
    expect(standin.cancelled(standin.statements[0]?.id ?? "")).toBe(true);
  });

  it("sends nothing where the run was stopped before its statement was", async () => {
    const connection = await connect();
    const controller = new AbortController();
    controller.abort();
    const error = await failure(
      connection.run(sql("SELECT 1"), options({ signal: controller.signal })),
    );
    expect(error.code).toBe("query-cancelled");
    expect(standin.requests).toEqual([]);
  });

  it("comes with the run's own time limit, saying where the time went", async () => {
    const connection = await connect();
    for (const [state, words] of [
      ["PENDING", /waited for the SQL warehouse, which was starting or busy/],
      ["RUNNING", /took longer than allowed/],
    ] as const) {
      standin.answer = () => ({ before: [state], forever: true });
      const { error, outcomes } = await lingering(connection, 700);
      expect(error).toMatchObject({
        code: "query-timeout",
        message: expect.stringMatching(words),
      });
      expect(outcomes).toEqual([{ confirmed: true }]);
    }
  });

  it("is not confirmed by an answer that does not say this statement ended", async () => {
    const connection = await connect();
    const unconfirmed = [{ confirmed: false, reason: expect.stringMatching(/did not confirm/) }];
    standin.answer = () => ({ before: ["RUNNING"], forever: true });
    standin.cancels = false;
    /** Its outcomes, with twice the time where that passed before its start was answered: there is no name to ask by then. */
    const outcomesOf = async (on: Connection, text?: string) => {
      for (let limit = 300; ; limit *= 2) {
        const { outcomes } = await lingering(on, limit, text);
        const unnamed = outcomes.some(
          (each) => !each.confirmed && each.reason.includes("did not say whether it started"),
        );
        if (!unnamed || limit > 20_000) return outcomes;
      }
    };
    // Received, and ignored: asked for once, and its state again and again.
    expect(await outcomesOf(connection)).toEqual(unconfirmed);
    expect(standin.count("/cancel")).toBe(1);
    const state = (id: string, is: string, more: object = {}) =>
      JSON.stringify({ statement_id: id, status: { state: is, ...more } });
    /** An answer that says the statement is in a state, and goes on with `rest`. */
    const going = (id: string, rest: string, is = "SUCCEEDED") =>
      `${state(id, is).slice(0, -1)}${rest}`;
    const answers: [string, (id: string) => Interference | string][] = [
      ["no such statement", () => ({ status: 404, body: { error_code: "NOT_FOUND" } })],
      ["a state there is not", (id) => state(id, "OTHER")],
      ["no state", (id) => JSON.stringify({ statement_id: id, status: {} })],
      ["another statement's end", () => state("01ef9999", "CANCELED")],
      ["nobody's end", () => '{"status":{"state":"CANCELED"}}'],
      ["no JSON", () => "<html></html>"],
      ["its end, then no JSON", (id) => going(id, ',"result":{"data_array":[["1"]] "more":1}}')],
      ["its end, among no rows", (id) => going(id, ',"result":{"data_array":[["1" "2"]]}}')],
      ["its end, in an answer without one", (id) => going(id, ',"result":{"data_array":[["1"]')],
      ["an answer that does not end", () => ({ hold: "body" })],
      ["its state, then its end", (id) => going(id, ',"status":{"state":"CANCELED"}}', "RUNNING")],
      ["its end, then its state", (id) => going(id, ',"status":{"state":"RUNNING"}}')],
      ["another's name, then its own", (id) => going("01ef9999", `,"statement_id":"${id}"}`)],
      ["its end, and why it failed", (id) => state(id, "SUCCEEDED", { error: { message: "No." } })],
    ];
    standin.interfere = ({ method, path }) => {
      const sent = standin.statements.find(({ id }) => path.endsWith(id));
      const at = /\nSELECT (\d+)$/.exec(sent?.text ?? "")?.[1];
      if (sent === undefined || method !== "GET" || standin.count(`${sent.id}/cancel`) === 0) {
        return undefined;
      }
      const given = answers[Number(at)]?.[1](sent.id);
      return typeof given === "string" ? { instead: given } : given;
    };
    // At once, each over connections of its own: every one is asked until its time has passed.
    await Promise.all(
      answers.map(async ([name], at) => {
        const own = await connect();
        expect(await outcomesOf(own, `SELECT ${at}`), name).toEqual(unconfirmed);
        expect(standin.statements.some(({ text }) => text.endsWith(`\nSELECT ${at}`))).toBe(true);
      }),
    );
    // Nothing is held for them any longer.
    await until(() => standin.open === 0);
    // Once it says so, it is.
    let asked = 0;
    standin.cancels = true;
    standin.interfere = ({ method, path }) => {
      const id = standin.statements.at(-1)?.id ?? "";
      return standin.cancelled(id) && method === "GET" && path.endsWith(id) && ++asked < 3
        ? { status: 404 }
        : undefined;
    };
    expect((await lingering(connection, 1000)).outcomes).toEqual([{ confirmed: true }]);
    expect(asked).toBe(3);
  });

  it("is confirmed by no answer that broke off, or contradicted itself, among a result's rows", async () => {
    // The rows come before the answer's end: it has said that the statement succeeded by then.
    const connection = await connect({ results: "workspace" });
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(2) });
    for (const rest of [
      ',"status":{"state":"RUNNING"}}',
      ',"statement_id":"01ef9999"}',
      ',"status":{"state":"FAILED","error":{"error_code":"UNKNOWN","message":"No."}}}',
    ]) {
      const cancels = standin.count("/cancel");
      standin.rewrite = (body) =>
        body.includes("data_array") && standin.count("/cancel") === cancels
          ? `${body.slice(0, -1)}${rest}`
          : body;
      const stops: Promise<StopOutcome>[] = [];
      const reading = connection
        .run(
          sql("SELECT 1"),
          options({
            lingering: (stop) => {
              stops.push(stop);
            },
          }),
        )
        .then((handle) => collect(handle, LIMITS));
      expect((await failure(reading)).message, rest).toMatch(/cannot read/);
      expect(await Promise.all(stops), rest).toEqual([{ confirmed: true }]);
      // Asked for, not taken from what could not be read.
      expect(standin.count("/cancel") - cancels, rest).toBe(1);
    }
  });

  /** Ways a statement is taken in without its id coming back. */
  const losses: [string, Interference][] = [
    ["a connection that broke", { hangUp: "after" }],
    ["an answer cut short", { cutAt: 10 }],
    ["an answer that is no JSON", { instead: "<html></html>" }],
    ["an answer that names no statement", { instead: '{"status":{"state":"PENDING"}}' }],
    [
      "an answer that names it twice",
      { instead: '{"statement_id":"1","statement_id":"2","status":{"state":"PENDING"}}' },
    ],
    // None of these is the API's own word that it did not start one.
    ["a server in between that is away", { status: 503, done: true, body: "Service unavailable" }],
    ["one that lets no more through", { status: 429, done: true, body: "Too many requests" }],
    ["one that lets no answer through", { status: 403, done: true, body: { message: "Blocked" } }],
    ["one that knows no such path", { status: 404, done: true }],
    [
      "the service's own failure",
      { status: 500, done: true, body: { error_code: "INTERNAL_ERROR", message: "Oops" } },
    ],
    [
      "a refusal that says two things",
      { status: 400, done: true, body: '{"error_code":"BAD_REQUEST","error_code":"UNKNOWN"}' },
    ],
    // Nor is a code the reference has not, or has for something else.
    ...(
      [
        ["whose code is empty", 403, ""],
        ["whose code is a number", 403, 403],
        ["at a limit, whose code is empty", 429, ""],
        ["whose code nobody knows", 400, "SOMETHING_ELSE"],
        ["whose code is of another status", 403, "RESOURCE_EXHAUSTED"],
        ["that aborts it", 409, "ABORTED"],
        ["of a workspace that is away", 503, "TEMPORARILY_UNAVAILABLE"],
        ["of a workspace under maintenance", 503, "SERVICE_UNDER_MAINTENANCE"],
      ] as const
    ).map(([which, status, code]): [string, Interference] => [
      `an answer ${which}`,
      { status, done: true, body: { error_code: code, message: "No." } },
    ]),
  ];

  it.each(losses)("finds one lost to %s by its label", async (_, lost) => {
    standin.readsHistory = true;
    standin.answer = () => ({ before: ["RUNNING"], forever: true });
    for (const credentials of [{}, PRINCIPAL]) {
      const connection = await connect(credentials);
      standin.statements.length = 0;
      standin.interfere = ({ path }) => (path.endsWith("/statements") ? lost : undefined);
      // Newer queries that fill the first page, and one that only speaks of the label.
      standin.others = () =>
        Array.from({ length: 150 }, (_, index) => ({
          id: `other-${index}`,
          text: `SELECT '${standin.statements[0]?.text}'`,
        }));
      const { error, outcomes } = await lingering(connection, 5000);
      expect(error.code).toMatch(/^(?:datasource-unavailable|query-failed)$/);
      expect(outcomes).toEqual([{ confirmed: true }]);
      expect(standin.statements).toHaveLength(1);
      expect(standin.cancelled(standin.statements[0]?.id ?? "")).toBe(true);
      expect(standin.count("other-")).toBe(0);
    }
  });

  it("of one that is lost is not confirmed where the history does not say, or may not be read", async () => {
    standin.answer = () => ({ before: ["RUNNING"], forever: true });
    const lost = [{ confirmed: false, reason: expect.stringMatching(/does not know its ID/) }];
    for (const credentials of [{}, PRINCIPAL]) {
      const connection = await connect(credentials);
      standin.interfere = ({ path }) =>
        path.endsWith("/statements") ? { hangUp: "after" } : undefined;
      standin.readsHistory = false;
      const from = Date.now();
      expect((await lingering(connection)).outcomes).toEqual(lost);
      // It may be running, so it is counted until the run's own time would have passed.
      expect(Date.now() - from).toBeGreaterThan(300);
      // It has the scope, and the statement never arrived.
      standin.readsHistory = true;
      standin.interfere = ({ path }) =>
        path.endsWith("/statements") ? { hangUp: "before" } : undefined;
      expect((await lingering(connection)).outcomes).toEqual(lost);
    }
    // Asked for once where Novi may not, and again and again where it may.
    expect(standin.count("/history/queries")).toBeGreaterThan(3);
  });

  it("is not sent for one the service says it did not start", async () => {
    const connection = await connect();
    for (const [status, code] of [
      [400, "BAD_REQUEST"],
      [401, "UNAUTHENTICATED"],
      // By what the status means, whoever answers.
      [401, undefined],
      [403, "PERMISSION_DENIED"],
      [400, "INVALID_PARAMETER_VALUE"],
      [404, "NOT_FOUND"],
      [404, "ENDPOINT_NOT_FOUND"],
      [404, "RESOURCE_DOES_NOT_EXIST"],
    ] as const) {
      standin.interfere = () => ({ status, body: { error_code: code, message: "No." } });
      expect((await lingering(connection)).outcomes, `${status} ${code}`).toEqual([]);
    }
    expect(standin.count("/cancel") + standin.count("/history/queries")).toBe(0);
    standin.interfere = ({ method }) => (method === "POST" ? { status: 502 } : undefined);
    expect((await lingering(connection)).outcomes).toEqual([
      { confirmed: false, reason: expect.stringMatching(/does not know its ID/) },
    ]);
    // A certificate that is not trusted, and nobody there: nothing was sent.
    const nowhere: FormValue[] = [{ caCertificate: "" }, { host: `${WORKSPACE}:1` }];
    for (const extra of nowhere) {
      expect((await lingering(await connect(extra))).outcomes).toEqual([]);
    }
  });

  it("holds no connection past its time, whichever answer does not end", async () => {
    standin.answer = () => ({ before: ["RUNNING"], forever: true });
    const connection = await connect();
    for (const ending of ["/statements", "/cancel"]) {
      standin.interfere = ({ path }) => (path.endsWith(ending) ? { hold: "body" } : undefined);
      const { error, outcomes } = await lingering(connection);
      expect(error.code, ending).toBe("query-timeout");
      expect(outcomes, ending).toMatchObject([{ confirmed: false }]);
      await until(() => standin.open === 0);
    }
    // A refusal whose text never ends is a refusal all the same.
    standin.interfere = () => ({ status: 401, body: "Unauthorized", hold: "body" });
    const { error, outcomes } = await lingering(connection, 20_000);
    expect(error).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/refused the access token/),
    });
    expect(outcomes).toEqual([]);
    await until(() => standin.open === 0);
  });

  it("ends the reading of a result, whose statement has ended by itself", async () => {
    const connection = await connect();
    standin.answer = () => ({ columns: NUMBERS, rows: numbers(9000), partRows: 3000 });
    const stops: Promise<StopOutcome>[] = [];
    const handle = await connection.run(
      sql("SELECT 1"),
      options({
        lingering: (stop) => {
          stops.push(stop);
        },
      }),
    );
    for await (const _ of handle.batches) break;
    expect(await Promise.all(stops)).toEqual([{ confirmed: true }]);
    expect(standin.count("/cancel")).toBe(0);
    expect(standin.count("GET storage")).toBe(1);
  });

  it("comes with closing the connection, which starts nothing more", async () => {
    standin.answer = () => ({ before: ["RUNNING"], forever: true });
    const connection = await connect();
    const work = failure(connection.run(sql("SELECT 1"), options()));
    await until(() => standin.count("GET ") > 0);
    await connection.close();
    await work;
    expect(standin.cancelled(standin.statements[0]?.id ?? "")).toBe(true);
    const error = await failure(connection.run(sql("SELECT 1"), options()));
    expect(error).toMatchObject({ code: "datasource-unavailable" });
    expect(standin.statements).toHaveLength(1);
  });
});

describe("a Databricks service that is busy, away, or breaks off", () => {
  it("is asked again after as long as it says, for a statement and for its state", async () => {
    const connection = await connect();
    standin.interfere = ({ server, path, earlier }) => {
      if (server === "storage") return undefined;
      // The first request to each path.
      if (earlier > 0) return undefined;
      return {
        status: 429,
        ...(path.endsWith("/statements") ? { headers: { "Retry-After": "1" } } : {}),
        body: { error_code: "REQUEST_LIMIT_EXCEEDED", message: "Too many requests" },
      };
    };
    pauses.length = 0;
    expect((await rowsOf(connection)).rows).toEqual([[1]]);
    expect(standin.statements).toHaveLength(1);
    expect(pauses[0]).toBeGreaterThanOrEqual(1000);
  });

  it("is asked for a statement's state again where the connection broke, and never started twice", async () => {
    const connection = await connect();
    standin.interfere = ({ server, method, earlier }) =>
      server === "workspace" && method === "GET" && earlier === 0
        ? { hangUp: "before" }
        : undefined;
    expect((await rowsOf(connection)).rows).toEqual([[1]]);
    standin.interfere = ({ method }) => (method === "POST" ? { hangUp: "before" } : undefined);
    const before = standin.count("POST ");
    await failure(connection.run(sql("SELECT 1"), options({ timeoutMs: 1000 })));
    expect(standin.count("POST ") - before).toBe(1);
  });
});

describe("what a person is told when Databricks refuses", () => {
  const refusals: [string, { status: number; code?: string; text: string }, string, RegExp][] = [
    [
      "a token it does not take",
      { status: 401, code: "UNAUTHENTICATED", text: "Invalid token" },
      "datasource-unavailable",
      /refused the access token.*make a new one/,
    ],
    [
      "a token of too few scopes",
      {
        status: 403,
        code: "PERMISSION_DENIED",
        text: "Provided token does not have required scopes: sql",
      },
      "datasource-unavailable",
      /scope “sql” at full access/,
    ],
    [
      "an account that may not use the warehouse",
      {
        status: 403,
        code: "PERMISSION_DENIED",
        text: "You do not have permission to use the SQL Warehouse.",
      },
      "datasource-unavailable",
      /“Can use” permission/,
    ],
    [
      "an address its access list leaves out",
      {
        status: 403,
        code: "PERMISSION_DENIED",
        text: "Source IP address: 203.0.113.9 is blocked by Databricks IP ACL",
      },
      "datasource-unavailable",
      /IP access list/,
    ],
    [
      "a warehouse there is not",
      { status: 404, code: "RESOURCE_DOES_NOT_EXIST", text: "No warehouse" },
      "datasource-unavailable",
      /no such SQL warehouse/,
    ],
    [
      "a workspace under maintenance",
      { status: 503, code: "SERVICE_UNDER_MAINTENANCE", text: "" },
      "datasource-unavailable",
      /not available at the moment/,
    ],
    [
      "another address",
      { status: 303, text: "" },
      "datasource-unavailable",
      /redirect.*workspace's own address/,
    ],
  ];

  it.each(refusals)("%s", async (_, { status, code, text }, expected, words) => {
    const connection = await connect();
    standin.interfere = () => ({ status, body: { error_code: code, message: `${text} ${TOKEN}` } });
    const stops: Promise<StopOutcome>[] = [];
    const lingering = (stop: Promise<StopOutcome>) => {
      stops.push(stop);
    };
    const run = options({ lingering });
    const error = await failure(connection.run(sql("SELECT 1"), run));
    expect(error).toMatchObject({ code: expected, message: expect.stringMatching(words) });
    holdsNoSecret(error);
    // What the service itself refused holds no place; what somebody else did, or a service that is
    // away, may be running.
    expect(stops).toHaveLength(code === undefined || status === 503 ? 1 : 0);
  });

  const failures: [string, NonNullable<Outcome["fails"]>, string, RegExp][] = [
    [
      "a table it may not read",
      {
        code: "BAD_REQUEST",
        sqlState: "42501",
        message: "[INSUFFICIENT_PERMISSIONS] Insufficient privileges",
      },
      "forbidden",
      /grant it SELECT.*USE CATALOG/,
    ],
    [
      "a scope that only reads tables",
      {
        code: "BAD_REQUEST",
        message: "[OP_NOT_SUPPORTED_READ_ONLY] Not supported. SQLSTATE: 42KD1",
      },
      "forbidden",
      /API scope only reads/,
    ],
    [
      "a catalog there is not",
      {
        code: "BAD_REQUEST",
        message: "[NO_SUCH_CATALOG_EXCEPTION] Catalog 'x' was not found. SQLSTATE: 42704",
      },
      "query-failed",
      /reads a catalog that is not in this workspace/,
    ],
    [
      "a warehouse's own time limit",
      { code: "DEADLINE_EXCEEDED", message: "Statement timed out" },
      "query-cancelled",
      /warehouse's own time limit/,
    ],
    [
      "a warehouse out of memory",
      { code: "UNKNOWN", message: "java.lang.OutOfMemoryError: x" },
      "query-failed",
      /ran out of memory/,
    ],
    [
      "a number past what the warehouse holds, by its SQLSTATE",
      { code: "BAD_REQUEST", sqlState: "22003", message: "[ARITHMETIC_OVERFLOW] Overflow." },
      "query-failed",
      /A number this question computes is past the largest/,
    ],
    [
      "one by its condition alone",
      { code: "BAD_REQUEST", message: "[NUMERIC_VALUE_OUT_OF_RANGE.WITH_SUGGESTION] 1E38" },
      "query-failed",
      /A number this question computes is past the largest/,
    ],
    [
      "one the statement raised, where the warehouse would make it missing",
      {
        code: "BAD_REQUEST",
        sqlState: "P0001",
        message: "[USER_RAISED_EXCEPTION] ARITHMETIC_OVERFLOW: a number of more than 38 digits",
      },
      "query-failed",
      /A number this question computes is past the largest/,
    ],
    [
      "a queue that is full",
      { code: "RESOURCE_EXHAUSTED", message: "Too many queries" },
      "datasource-unavailable",
      /too busy/,
    ],
    [
      "a result it no longer has",
      { state: "CLOSED", code: "", message: "" },
      "query-failed",
      /no longer has this query's result/,
    ],
  ];

  it.each(failures)("%s", async (_, fails, expected, words) => {
    const connection = await connect();
    standin.answer = () => ({ fails });
    const stops: unknown[] = [];
    const error = await failure(
      connection.run(sql("SELECT 1"), options({ lingering: (stop) => stops.push(stop) })),
    );
    expect(error).toMatchObject({ code: expected, message: expect.stringMatching(words) });
    expect(stops).toEqual([]);
  });

  it("a statement it cannot run, with its own words apart and the place they name", async () => {
    const connection = await connect();
    const message =
      "[TABLE_OR_VIEW_NOT_FOUND] The table or view `nowhere` cannot be found. SQLSTATE: 42P01; line 3 pos 5;";
    standin.answer = () => ({ fails: { code: "BAD_REQUEST", message } });
    // Its label is the first line of what is sent: the third is the query's second.
    const error = await failure(connection.run(sql("SELECT '😀' AS a\nFROM nowhere"), options()));
    expect(error).toMatchObject({
      code: "query-failed",
      details: {
        databaseMessage: message,
        databaseCode: "42P01",
        databasePosition: "SELECT '.' AS a\nFROM ".length + 1,
        databasePositionUnit: "character",
      },
    });
    expect(error.message).not.toContain("nowhere");
  });

  it("a certificate it cannot verify, and a workspace nothing answers at", async () => {
    const unknown = await failure(rowsOf(await connect({ caCertificate: "" })));
    expect(unknown).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/could not verify the certificate/),
    });
    const nobody = await failure(rowsOf(await connect({ host: `${WORKSPACE}:1` })));
    expect(nobody).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/Nothing accepted the connection/),
    });
    const metadata = await failure(rowsOf(await connect({ host: "169.254.169.254" })));
    expect(metadata).toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(/link-local/),
    });
    expect(standin.requests).toEqual([]);
  });
});

describe("a Databricks service principal", () => {
  it("signs in once for the statements that need it, and again as its token runs out", async () => {
    const connection = await connect(PRINCIPAL);
    await Promise.all(Array.from({ length: 4 }, () => rowsOf(connection)));
    expect(standin.issued).toHaveLength(1);
    // A token is renewed once half of a short life has passed.
    standin.revoke();
    standin.issued.length = 0;
    standin.tokenSeconds = 1;
    expect((await rowsOf(connection)).rows).toEqual([[1]]);
    expect(standin.issued.length).toBeGreaterThan(0);
    const before = standin.issued.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await rowsOf(connection)).rows).toEqual([[1]]);
    expect(standin.issued.length).toBeGreaterThan(before);
  });

  it("that is no longer taken says so, and never shows its secret or a token", async () => {
    const wrong = await failure(
      rowsOf(await connect({ ...PRINCIPAL, clientSecret: "dose-wrong" })),
    );
    expect(wrong).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/refused the service principal.*not expired/),
    });
    expect(standin.statements).toEqual([]);
    const connection = await connect(PRINCIPAL);
    await rowsOf(connection);
    const [token] = standin.issued;
    standin.answer = () => ({
      fails: { code: "UNKNOWN", message: `Bad ${token} ${CLIENT_SECRET}` },
    });
    const error = await failure(rowsOf(connection));
    expect(error.details?.databaseMessage).toBe("Bad [hidden] [hidden]");
    holdsNoSecret(error);
    // An answer that names two tokens gives none.
    standin.interfere = ({ path }) =>
      path === "/oidc/v1/token"
        ? { instead: '{"access_token":"one","access_token":"two","expires_in":3600}' }
        : undefined;
    const twice = await failure(rowsOf(await connect(PRINCIPAL)));
    expect(twice.message).toMatch(/an answer Novi cannot read/);
    // Refused for good: signed in again once, not for ever.
    standin.interfere = ({ path }) =>
      path.startsWith("/api/") ? { status: 401, body: { message: "Expired" } } : undefined;
    standin.issued.length = 0;
    await failure(rowsOf(connection));
    expect(standin.issued).toHaveLength(1);
  });
});

describe("what Databricks repeats of a credential", () => {
  it("in the answer to a sign-in goes no further: only what kind of refusal it is does", async () => {
    const description = `Authorization: Basic ${BASIC} was refused for ${CLIENT_SECRET}`;
    const refused = async (status: number, body: string | object) => {
      standin.interfere = ({ path }) => (path === "/oidc/v1/token" ? { status, body } : undefined);
      const error = await failure(rowsOf(await connect(PRINCIPAL)));
      holdsNoSecret(error);
      expect(JSON.stringify(error.toBody())).not.toContain("Authorization");
      return error;
    };
    for (const status of [400, 401, 403]) {
      const error = { error: "invalid_client", error_description: description };
      expect(await refused(status, error)).toMatchObject({
        code: "datasource-unavailable",
        message: expect.stringMatching(/refused the service principal/),
        details: { databaseCode: "invalid_client" },
      });
    }
    expect(await refused(400, { error: "invalid_scope", error_description: BASIC })).toMatchObject({
      message: expect.stringMatching(/scope “sql” at full access/),
    });
    // What is no code of a sign-in's is not taken for one.
    expect(await refused(401, { error: CLIENT_SECRET })).toMatchObject({
      details: { databaseCode: "401" },
    });
    expect(await refused(404, `<html>${description}</html>`)).toMatchObject({
      message: expect.stringMatching(/did not answer a sign-in as a Databricks workspace does/),
    });
    await refused(500, description);
  });

  it("is hidden in every field of an error, whatever the service calls it", async () => {
    const connection = await connect();
    const named = { error_code: TOKEN, message: `Bad ${TOKEN}` };
    standin.interfere = () => ({ status: 400, body: named });
    const refusal = await failure(connection.run(sql("SELECT 1"), options()));
    holdsNoSecret(refusal);
    expect(refusal.details).toMatchObject({
      databaseMessage: "Bad [hidden]",
      databaseCode: "400",
    });
    standin.interfere = () => undefined;
    standin.answer = () => ({ fails: { code: TOKEN, sqlState: TOKEN, message: `Bad ${TOKEN}` } });
    const failed = await failure(connection.run(sql("SELECT 1"), options()));
    holdsNoSecret(failed);
    expect(failed.details).toMatchObject({
      databaseMessage: "Bad [hidden]",
      databaseCode: "FAILED",
    });
  });

  it("is hidden where it is written as a code is, and in either case", async () => {
    const own = "SecretExample42";
    const hidesIt = (error: NoviError) => {
      const said = `${JSON.stringify(error.toBody())}${inspect(error, { depth: null })}`;
      expect(said.toLowerCase()).not.toContain(own.toLowerCase());
      return error;
    };
    const echo = own.toUpperCase();
    // Of a sign-in's answer, its status and the codes a sign-in is refused with are all there is.
    const principal = { ...PRINCIPAL, clientSecret: own };
    for (const status of [303, 401, 404, 429, 500, 503]) {
      for (const body of [{ error: echo }, { error_code: echo, message: echo }, echo]) {
        standin.interfere = () => ({ status, body });
        const signIn = await connect(principal);
        for (const work of [() => signIn.test(), () => rowsOf(signIn)]) {
          expect(hidesIt(await failure(work())).details).toEqual({ databaseCode: String(status) });
        }
      }
    }
    // The stand-in takes the token it knows alone: these answers are given to any.
    const connection = await connect({ token: own });
    const said = `Bad ${own}, ${echo}, ${own.toLowerCase()}`;
    const hidden = {
      databaseCode: "[hidden]",
      databaseMessage: "Bad [hidden], [hidden], [hidden]",
    };
    standin.interfere = () => ({ status: 400, body: { error_code: echo, message: said } });
    expect(hidesIt(await failure(rowsOf(connection))).details).toEqual(hidden);
    const failed = { state: "FAILED", error: { error_code: echo, message: said } };
    standin.interfere = ({ method }) => ({
      status: 200,
      body: {
        statement_id: "01ef-1",
        status: method === "POST" ? { state: "PENDING" } : failed,
      },
    });
    expect(hidesIt(await failure(rowsOf(connection))).details).toEqual(hidden);
  });

  it("is no token where it is too short to be hidden", async () => {
    standin.interfere = ({ path }) =>
      path === "/oidc/v1/token"
        ? { instead: '{"access_token":"Q7Z","expires_in":3600}' }
        : { status: 400, body: { error_code: "BAD_REQUEST", message: "Bad Q7Z" } };
    const error = await failure(rowsOf(await connect(PRINCIPAL)));
    expect(error.message).toMatch(/an answer Novi cannot read/);
    expect(JSON.stringify(error.toBody())).not.toContain("Q7Z");
    expect(standin.count("/statements")).toBe(0);
  });

  it("is hidden as a sign-in carries it, and for every token that may still be in use", async () => {
    const connection = await connect(PRINCIPAL);
    for (let renewal = 0; renewal < 7; renewal++) {
      await rowsOf(connection);
      standin.revoke();
    }
    expect(standin.issued).toHaveLength(7);
    const [first] = standin.issued;
    // With the padding that ends base64, and without it.
    const message = `Bearer ${first}, Basic ${BASIC}, Basic ${BASIC.replace(/=+$/, "")}.`;
    standin.answer = () => ({ fails: { code: "UNKNOWN", message } });
    const error = await failure(rowsOf(connection));
    holdsNoSecret(error);
    expect(String(error.details?.databaseMessage).replaceAll("=", "")).toBe(
      "Bearer [hidden], Basic [hidden], Basic [hidden].",
    );
  });

  it("in a cell is no version, and is not repeated where it is no value", async () => {
    standin.answer = ({ text }) =>
      text.includes("current_version")
        ? { columns: [["it", "STRING"]], rows: [[TOKEN]] }
        : { columns: [["at", "TIMESTAMP"]], rows: [[`2026-03-08 07:30:00 ${TOKEN}`]] };
    const connection = await connect({ results: "workspace" });
    expect(await connection.test()).toEqual({ version: "Databricks SQL" });
    holdsNoSecret(await failure(rowsOf(connection)));
    // Nor is a secret written as one is. The stand-in takes the token it knows alone: this answers any.
    const cell = async (value: string) => {
      const place = { chunk_index: 0, row_offset: 0, row_count: 1 };
      const column = { name: "it", position: 0, type_name: "STRING", type_text: "STRING" };
      const answer = {
        status: { state: "SUCCEEDED" },
        manifest: {
          format: "JSON_ARRAY",
          schema: { column_count: 1, columns: [column] },
          total_chunk_count: 1,
          total_row_count: 1,
          chunks: [place],
          truncated: false,
        },
        result: { ...place, data_array: [[value]] },
      };
      standin.interfere = ({ method }) => ({
        status: 200,
        body: {
          statement_id: "01ef-1",
          ...(method === "POST" ? { status: { state: "PENDING" } } : answer),
        },
      });
      return (await connect({ token: "473182", results: "workspace" })).test();
    };
    expect(await cell("2026.45")).toEqual({ version: "Databricks SQL 2026.45" });
    expect(await cell("473182")).toEqual({ version: "Databricks SQL" });
  });

  it("is hidden in the names an error says, which a sync's status keeps, however they are written", async () => {
    // A host is in lower case, and so are Unity Catalog's names: a credential in one is too.
    const token = `${TOKEN}-ABC`;
    const hidesIt = (error: NoviError) => {
      const said = `${JSON.stringify(error.toBody())}${inspect(error, { depth: null })}`;
      expect(said).toContain("[hidden]");
      expect(said.toLowerCase()).not.toContain(token.toLowerCase());
    };
    const connection = await connect({ token, results: "storage" });
    // The stand-in takes the token it knows alone: these answers are given to any.
    let sent = 0;
    const link = `https://${token}.example.test/part?X-Signature=of-a-link`;
    standin.interfere = ({ method }) => ({
      status: 200,
      body: {
        statement_id: "01ef-1",
        ...(method === "POST"
          ? { status: { state: "PENDING" } }
          : {
              status: { state: "SUCCEEDED" },
              manifest: {
                format: "JSON_ARRAY",
                schema: {
                  column_count: 1,
                  columns: [{ name: "n", position: 0, type_text: "INT" }],
                },
                total_chunk_count: 1,
                total_row_count: 1,
                truncated: false,
              },
              result: {
                external_links: [
                  { chunk_index: 0, row_offset: 0, row_count: 1, external_link: link },
                ],
              },
            }),
      },
    });
    const refused = await failure(rowsOf(connection));
    expect(refused.message).toMatch(/cloud storage at \[hidden\]\.example\.test/);
    hidesIt(refused);
    standin.interfere = () => {
      sent += 1;
      return undefined;
    };
    for (const schemas of [[`dev.${token}`], [token], [`${token.toLowerCase()}.sales`]]) {
      const named = await connect({ token, catalogs: "main" });
      const listing = async () => {
        for await (const _ of named.introspect({ schemas })) {
          // Refused before anything is listed.
        }
      };
      hidesIt(await failure(listing()));
    }
    expect(sent).toBe(0);
    // As long as a name is, an error holds no more of it than of any text of an engine's.
    const long = await connect({ catalogs: "main" });
    const listing = async () => {
      for await (const _ of long.introspect({ schemas: [`dev.${"x".repeat(100_000)}`] })) {
        // The same.
      }
    };
    expect(Buffer.byteLength((await failure(listing())).message)).toBeLessThanOrEqual(16 * 1024);
    // A catalog somebody typed the token for.
    standin.answer = () => ({ columns: [["it", "STRING"]], rows: [] });
    standin.interfere = () => undefined;
    const missing = await failure((await connect({ catalogs: TOKEN })).test());
    expect(missing.message).toMatch(/no catalog named "\[hidden\]"/);
    holdsNoSecret(missing);
  });

  it("is written to no log: the driver writes none, and words a stop's reason itself", async () => {
    const reasons: StopOutcome[] = [];
    const lines = await written(contextWith(), async (heard) => {
      const connection = await connect(PRINCIPAL, heard);
      standin.answer = () => ({ before: ["RUNNING"], forever: true });
      standin.cancels = false;
      const echo = `Bearer ${standin.issued[0]} ${CLIENT_SECRET} ${BASIC}`;
      standin.interfere = ({ path }) =>
        path.endsWith("/cancel") ? { status: 500, body: { message: echo } } : undefined;
      reasons.push(...(await lingering(connection)).outcomes);
      standin.interfere = () => ({ status: 401, body: { error: "x", error_description: echo } });
      await failure(rowsOf(await connect(PRINCIPAL, heard)));
    });
    expect(lines).toEqual([]);
    expect(reasons).toEqual([
      { confirmed: false, reason: expect.stringMatching(/^Databricks did not confirm that/) },
    ]);
    expect(JSON.stringify(reasons)).not.toContain(CLIENT_SECRET);
  });
});

describe("the stand-in for Databricks", () => {
  /** What it says against a statement sent through the driver, which sends any as it is given. */
  const against = async (text: string, params: SqlParam[] = [], kinds: ParamKind[] = []) => {
    const connection = await connect();
    const error = await failure(connection.run(sql(text, params, kinds), options()));
    expect(standin.statements).toEqual([]);
    return { error, broken: standin.broken.splice(0) };
  };

  it("takes a statement only with every parameter it names, once, and no other", async () => {
    expect((await against("SELECT :p1")).broken).toEqual([":p1 is bound to nothing."]);
    expect((await against("SELECT :p1, :p2", ["a"])).broken).toEqual([":p2 is bound to nothing."]);
    // What only looks like one: in strings, names, comments, and paths into a value, and a cast.
    const none = "SELECT ':p1', \":p1\", r'\\', `:p1`, doc:p1, x::INT -- :p1\n/* :p1 */ FROM t";
    expect((await against(none, ["a"])).broken).toEqual([":p1 is not in the text."]);
    expect((await rowsOf(await connect(), none)).rows).toEqual([[1]]);
    const twice = await connect();
    await collect(await twice.run(sql("SELECT :p1, :p1", ["a"]), options()), LIMITS);
  });

  it("takes only a value its type has", async () => {
    const cases: [ParamKind, SqlParam, boolean][] = [
      ["integer", "9223372036854775807", true],
      ["integer", "-9223372036854775808", true],
      ["integer", "9223372036854775808", false],
      ["integer", "1.0", false],
      ["number", 1.7976931348623157e308, true],
      ["number", "1e309", false],
      ["number", Number.NaN, false],
      ["boolean", "yes", false],
      ["date", "2024-02-29", true],
      ["date", "2026-02-30", false],
      ["date", "2026-13-01", false],
      ["local", "2026-02-28 23:59:59.5", true],
      ["local", "2026-02-28 24:00:00", false],
      ["instant", "2026-04-30T00:00:00.000Z", true],
      ["instant", "2026-04-31T00:00:00.000Z", false],
      ["instant", "2026-04-30 00:00:00", false],
    ];
    for (const [kind, value, taken] of cases) {
      standin.statements.length = 0;
      const connection = await connect();
      const run = connection.run(sql("SELECT :p1", [value], [kind]), options());
      if (taken) await collect(await run, LIMITS);
      else await failure(run);
      const said = `${kind} ${value}`;
      expect({ said, sent: standin.statements.length }).toEqual({ said, sent: taken ? 1 : 0 });
      expect(standin.broken.splice(0), said).toHaveLength(taken ? 0 : 1);
    }
  });

  it("takes no statement longer than the API does", async () => {
    const text = `SELECT '${"x".repeat(16 * 1024 * 1024)}'`;
    const { error, broken } = await against(text);
    expect(broken).toEqual(["A statement of more than 16 MiB."]);
    expect(error.code).toBe("query-failed");
  });
});

/** What a statement was sent with, beside its text and its values. */
const SENT: Omit<SentStatement, "text" | "parameters"> = {
  id: "",
  disposition: "INLINE",
  rowLimit: undefined,
  byteLimit: undefined,
};

/** Unity Catalog's information schema, on SQLite: the listing's statements run on it as they are written. */
class InformationSchema {
  readonly #database = new DatabaseSync(":memory:");

  constructor() {
    this.#database.exec(`
CREATE TABLE catalogs (catalog_name TEXT);
CREATE TABLE schemata (catalog_name TEXT, schema_name TEXT);
CREATE TABLE tables (table_catalog TEXT, table_schema TEXT, table_name TEXT, table_type TEXT, comment TEXT);
CREATE TABLE columns (
  table_catalog TEXT, table_schema TEXT, table_name TEXT, column_name TEXT, ordinal_position INT,
  full_data_type TEXT, is_nullable TEXT, partition_index INT, comment TEXT);
CREATE TABLE table_constraints (
  constraint_catalog TEXT, constraint_schema TEXT, constraint_name TEXT,
  table_catalog TEXT, table_schema TEXT, table_name TEXT, constraint_type TEXT);
CREATE TABLE key_column_usage (
  constraint_catalog TEXT, constraint_schema TEXT, constraint_name TEXT,
  table_catalog TEXT, table_schema TEXT, table_name TEXT, column_name TEXT,
  ordinal_position INT, position_in_unique_constraint INT);
CREATE TABLE referential_constraints (
  constraint_catalog TEXT, constraint_schema TEXT, constraint_name TEXT,
  unique_constraint_catalog TEXT, unique_constraint_schema TEXT, unique_constraint_name TEXT);`);
  }

  add(table: string, ...rows: (string | number | null)[][]): this {
    const [first] = rows;
    if (first === undefined) return this;
    const insert = this.#database.prepare(
      `INSERT INTO ${table} VALUES (${first.map(() => "?").join(", ")})`,
    );
    for (const row of rows) insert.run(...row);
    return this;
  }

  /** A table with an `id` and a `label`. */
  addTable(catalog: string, schema: string, name: string, type = "MANAGED"): this {
    return this.add("tables", [catalog, schema, name, type, null]).add(
      "columns",
      [catalog, schema, name, "id", 0, "bigint", "NO", null, null],
      [catalog, schema, name, "label", 1, "string", "YES", null, null],
    );
  }

  answer = ({ text, parameters }: SentStatement): Outcome => {
    const statement = this.#database.prepare(text.replaceAll("system.information_schema.", ""));
    statement.setReturnArrays(true);
    const values = Object.fromEntries(parameters.map(({ name, value }) => [name, value ?? null]));
    const rows = statement.all(values) as unknown as (string | number | null)[][];
    const width = rows[0]?.length ?? 1;
    return {
      columns: Array.from({ length: width }, (_, index) => [`c${index}`, "STRING"] as const),
      rows: rows.map((row) => row.map((value) => (value === null ? null : String(value)))),
    };
  };
}

describe("Databricks' tables", () => {
  const listed = async (connection: Connection, extra: IntrospectOptions = {}) => {
    const tables: IntrospectedTable[] = [];
    for await (const page of connection.introspect(extra)) tables.push(...page);
    return tables;
  };
  const names = (tables: readonly IntrospectedTable[]) =>
    tables.map(({ schema, name }) => `${schema}.${name}`);

  it("are Unity Catalog's, with their columns, partitions, and declared keys", async () => {
    const schema = new InformationSchema()
      .add("schemata", ["main", "sales"], ["main", "information_schema"], ["system", "access"])
      .add(
        "tables",
        ["main", "sales", "customers", "MANAGED", "People who buy"],
        ["main", "sales", "lines", "EXTERNAL", null],
        ["main", "sales", "totals", "MATERIALIZED_VIEW", ""],
        ["main", "sales", "big_orders", "VIEW", null],
      )
      .add(
        "columns",
        ["main", "sales", "customers", "id", 0, "bigint", "NO", null, null],
        [
          "main",
          "sales",
          "customers",
          "Name",
          1,
          "string collate UTF8_LCASE",
          "YES",
          null,
          "Full name",
        ],
        ["main", "sales", "lines", "region", 0, "string", "YES", 1, null],
        ["main", "sales", "lines", "day", 1, "date", "YES", 0, null],
        ["main", "sales", "lines", "customer", 2, "bigint", "YES", null, null],
        ["main", "sales", "lines", "at", 3, "timestamp", "YES", null, null],
        ["main", "sales", "lines", "total", 4, "decimal(12,2)", "YES", null, null],
        ["main", "sales", "totals", "doc", 0, "struct<a:int>", "YES", null, null],
        ["main", "sales", "big_orders", "id", 0, "bigint", "YES", null, null],
      )
      .add(
        "table_constraints",
        ["main", "sales", "customers_pk", "main", "sales", "customers", "PRIMARY KEY"],
        ["main", "sales", "lines_fk", "main", "sales", "lines", "FOREIGN KEY"],
      )
      .add(
        "key_column_usage",
        ["main", "sales", "customers_pk", "main", "sales", "customers", "id", 1, null],
        ["main", "sales", "lines_fk", "main", "sales", "lines", "customer", 1, 1],
      )
      .add("referential_constraints", [
        "main",
        "sales",
        "lines_fk",
        "main",
        "sales",
        "customers_pk",
      ]);
    standin.answer = schema.answer;
    const tables = await listed(await connect());
    expect(names(tables)).toEqual([
      "main.sales.big_orders",
      "main.sales.customers",
      "main.sales.lines",
      "main.sales.totals",
    ]);
    expect(tables.map(({ kind }) => kind)).toEqual([
      "view",
      "table",
      "external",
      "materialized-view",
    ]);
    const [, customers, lines] = tables;
    expect(customers).toMatchObject({
      schema: "main.sales",
      description: "People who buy",
      rowEstimate: null,
      mainTime: null,
      columns: [
        // Declared, and never enforced: not to be trusted as unique.
        {
          name: "id",
          databaseType: "BIGINT",
          nullable: false,
          primaryKey: false,
          declaredPrimaryKey: true,
          position: 0,
        },
        {
          name: "Name",
          databaseType: "STRING COLLATE UTF8_LCASE",
          description: "Full name",
          declaredPrimaryKey: false,
        },
      ],
    });
    expect(lines).toMatchObject({
      partitionKey: ["day", "region"],
      mainTime: "day",
      foreignKeys: [
        {
          column: "customer",
          references: { schema: "main.sales", table: "customers", column: "id" },
          enforced: false,
        },
      ],
    });
    expect(lines?.columns.map(({ temporalStorage }) => temporalStorage)).toEqual([
      null,
      "date",
      null,
      "instant",
      null,
    ]);
  });

  it("are listed in order a page at a time, from where a listing stopped, in the catalogs named", async () => {
    const schema = new InformationSchema().add(
      "schemata",
      ["samples", "tpch"],
      ["main", "b"],
      ["main", "a"],
      ["dev", "a"],
    );
    schema.addTable("samples", "tpch", "orders").addTable("dev", "a", "one");
    for (let n = 0; n < 1100; n++) schema.addTable("main", "a", `t${String(n).padStart(4, "0")}`);
    schema.addTable("main", "b", "last");
    standin.answer = schema.answer;
    const connection = await connect();
    const pages: number[] = [];
    const all: string[] = [];
    for await (const page of connection.introspect()) {
      pages.push(page.length);
      all.push(...names(page));
      expect(page.every(({ columns }) => columns.length === 2)).toBe(true);
    }
    expect(pages).toEqual([1, 500, 500, 101]);
    expect(all[0]).toBe("dev.a.one");
    expect(all.at(-1)).toBe("main.b.last");
    expect(all).toEqual([...all].sort());
    // Databricks' examples only where they are asked for.
    expect(all.some((name) => name.startsWith("samples."))).toBe(false);

    const after = { schema: "main.a", name: "t1097" };
    expect(names(await listed(connection, { after }))).toEqual([
      "main.a.t1098",
      "main.a.t1099",
      "main.b.last",
    ]);
    const chosen = ["main.b", "dev.a", "main.nothing_here"];
    expect(names(await listed(connection, { schemas: chosen }))).toEqual([
      "dev.a.one",
      "main.b.last",
    ]);
    const some = await connect({ catalogs: "Samples\r\n dev \n" });
    expect(names(await listed(some))).toEqual(["dev.a.one", "samples.tpch.orders"]);
    // A name may hold a comma: only a line ends one.
    standin.statements.length = 0;
    await listed(await connect({ catalogs: "sales,us\nmain" }));
    expect(standin.statements[0]?.parameters.map(({ value }) => value)).toEqual([
      "sales,us",
      "main",
    ]);
  });

  it("are not read of a schema outside the catalogs named, nor of one without a catalog", async () => {
    const connection = await connect({ catalogs: "main" });
    for (const [schemas, message] of [
      [
        ["main.a", "dev.sales"],
        /“dev\.sales” is not in the catalogs this data source reads \(main\)/,
      ],
      [["sales"], /named by their catalog and themselves.*“sales” is not/],
    ] as const) {
      expect(await failure(listed(connection, { schemas }))).toMatchObject({
        code: "invalid-request",
        message: expect.stringMatching(message),
      });
    }
    expect(standin.statements).toEqual([]);
  });

  it("have their names read in pages of a fixed size, the next once one is listed", async () => {
    const schema = new InformationSchema();
    const name = (n: number) => String(n).padStart(6, "0");
    const many = (count: number, row: (n: number) => (string | number | null)[]) =>
      Array.from({ length: count }, (_, n) => row(n));
    schema.add("schemata", ...many(5001, (n) => ["main", `s${name(n)}`]));
    schema.add(
      "tables",
      ...many(12_000, (n) => ["main", "s000000", `t${name(n)}`, "MANAGED", null]),
      ["main", "s005000", "last", "MANAGED", null],
    );
    // The statements themselves, answered here: thousands of them would wait long on the stand-in.
    const held: number[] = [];
    const ask: AskCatalog = async (text, params, most = Number.POSITIVE_INFINITY) => {
      const parameters = params.map((value, at) => ({ name: `p${at + 1}`, value: String(value) }));
      const { rows = [] } = schema.answer({ ...SENT, text, parameters });
      held.push(Math.min(rows.length, most));
      return {
        rows: rows.slice(0, most).map((row) => [...row]),
        truncated: rows.length > most,
      };
    };
    const pages = listTables(ask, [], {}, (text) => text);
    const first = await pages.next();
    expect(first.value).toHaveLength(500);
    // The schemas' names, the tables' names, and what describes the first 500.
    expect(held).toEqual([5000, 5000, 0, 0]);
    let count = 500;
    let last: string | undefined;
    for await (const page of pages) {
      count += page.length;
      last = names(page).at(-1);
    }
    expect({ count, last }).toEqual({ count: 12_001, last: "main.s005000.last" });
    expect(Math.max(...held)).toBe(5000);
  });

  it("have a link for a foreign key of one column, and none for a part of a longer one", async () => {
    const schema = new InformationSchema()
      .add("schemata", ["main", "a"])
      .addTable("main", "a", "customers")
      .addTable("main", "a", "orders");
    const key = (name: string, table: string, kind: string) => [
      ...["main", "a", name, "main", "a", table],
      kind,
    ];
    schema.add(
      "table_constraints",
      key("customers_pk", "customers", "PRIMARY KEY"),
      key("both_fk", "orders", "FOREIGN KEY"),
      key("id_fk", "orders", "FOREIGN KEY"),
    );
    const part = (name: string, table: string, column: string, at: number, to: number | null) => [
      ...["main", "a", name, "main", "a", table, column],
      at,
      to,
    ];
    schema.add(
      "key_column_usage",
      part("customers_pk", "customers", "id", 1, null),
      part("customers_pk", "customers", "label", 2, null),
      part("both_fk", "orders", "id", 1, 1),
      part("both_fk", "orders", "label", 2, 2),
      part("id_fk", "orders", "id", 1, 1),
    );
    schema.add(
      "referential_constraints",
      ["main", "a", "both_fk", "main", "a", "customers_pk"],
      ["main", "a", "id_fk", "main", "a", "customers_pk"],
    );
    standin.answer = schema.answer;
    const [, orders] = await listed(await connect());
    // Rows of one customer's id alone may be another's: that key takes both columns.
    expect(orders?.foreignKeys).toEqual([
      {
        column: "id",
        references: { schema: "main.a", table: "customers", column: "id" },
        enforced: false,
      },
    ]);
  });

  it("are not listed from an answer that leaves out a name or a type, is of others, or does not go on", async () => {
    const schema = new InformationSchema()
      .add("schemata", ["main", "a"])
      .addTable("main", "a", "one")
      .addTable("main", "a", "three")
      .add("table_constraints", ["main", "a", "one_pk", "main", "a", "one", "PRIMARY KEY"])
      .add("key_column_usage", ["main", "a", "one_pk", "main", "a", "one", "id", 1, null]);
    type Change = (rows: (string | null)[][]) => (string | null)[][];
    /** Whether a statement is the one that begins at a part of the information schema. */
    const reads = (text: string, part: string) =>
      new RegExp(`FROM system\\.information_schema\\.${part}\\b`).test(text);
    /** The statements answered here: what one that reads `part` gives is changed. */
    const asking =
      (part = "", change: Change = (rows) => rows): AskCatalog =>
      async (text, params) => {
        const parameters = params.map((value, at) => ({
          name: `p${at + 1}`,
          value: String(value),
        }));
        const { rows = [] } = schema.answer({ ...SENT, text, parameters });
        const read = rows.map((row) => [...row]);
        const changed = reads(text, part) ? change(read) : read;
        return { rows: changed, truncated: false };
      };
    /** The names of each page listed, and how the listing failed. */
    const listing = async (ask: AskCatalog, catalogs = ["main"]) => {
      const pages: string[][] = [];
      try {
        for await (const page of listTables(ask, catalogs, {}, (text) => text)) {
          pages.push(names(page));
        }
      } catch (error) {
        if (!isNoviError(error)) throw error;
        return { pages, failed: error.message };
      }
      return { pages, failed: null };
    };
    const as = (at: number, other: string | null) => (rows: (string | null)[][]) =>
      rows.map((row) => row.map((value, index) => (index === at ? other : value)));
    const without = (at: number) => as(at, null);
    const halfALink = (rows: (string | null)[][]) => as(2, "FOREIGN KEY")(as(4, "main")(rows));
    const twice = (rows: (string | null)[][]) => rows.flatMap((row) => [row, row]);
    const backward = (rows: (string | null)[][]) => rows.toReversed();
    const narrower = (rows: (string | null)[][]) => rows.map((row) => row.slice(0, 3));
    const unreadable: [string, string, Change][] = [
      ["a schema without a name", "schemata", without(1)],
      ["a table without a name", "tables", without(2)],
      ["a table without a schema", "tables", without(1)],
      ["a table without a type", "tables", without(3)],
      ["a column without a name", "columns", without(2)],
      ["a column without a type", "columns", without(3)],
      ["a column of no table", "columns", without(1)],
      ["a column that does not say whether it may be missing", "columns", without(4)],
      ["a key of no kind", "table_constraints", without(2)],
      ["a key of another kind", "table_constraints", as(2, "UNIQUE")],
      ["a key that leads to half a name", "table_constraints", halfALink],
      ["columns without most of what is asked", "columns", narrower],
      ["tables without most of it", "tables", narrower],
    ];
    // Published, they would take the place of what was asked for, and hide it.
    const others: [string, string, Change][] = [
      ["a schema of another catalog", "schemata", as(0, "other")],
      ["the information schema", "schemata", as(1, "information_schema")],
      ["a schema given twice", "schemata", twice],
      ["tables of another catalog", "tables", as(0, "other")],
      ["tables of another schema", "tables", as(1, "b")],
      ["tables given twice", "tables", twice],
      ["tables in another order", "tables", backward],
      ["columns of another catalog", "columns", as(7, "other")],
      ["columns of another schema", "columns", as(0, "b")],
      ["columns of a table before the page's", "columns", as(1, "all")],
      ["columns given twice", "columns", twice],
      ["keys of another catalog", "table_constraints", as(8, "other")],
      ["keys of a table after the page's", "table_constraints", as(1, "two")],
    ];
    for (const [cases, message] of [
      [unreadable, /cannot read/],
      [others, /some Novi had not asked for, or gave some twice/],
    ] as const) {
      for (const [name, part, change] of cases) {
        expect({ name, ...(await listing(asking(part, change))) }).toEqual({
          name,
          pages: [],
          failed: expect.stringMatching(message),
        });
      }
    }
    // Where no catalog is named, those left out are not taken either.
    for (const catalog of ["system", "samples"]) {
      expect(await listing(asking("schemata", as(0, catalog)), [])).toEqual({
        pages: [],
        failed: expect.stringMatching(/had not asked for/),
      });
    }
    const whole = { pages: [["main.a.one", "main.a.three"]], failed: null };
    expect(await listing(asking())).toEqual(whole);
    // A table made between two statements is of the page, and is the next listing's.
    const made: Change = (rows) => [
      ...rows.slice(0, 2),
      ["a", "other", "id", "bigint", "NO", null, null, "main"],
      ...rows.slice(2),
    ];
    expect(await listing(asking("columns", made))).toEqual(whole);
    // The same page again, whichever name it was asked to begin after: cut again, or as the last.
    for (const part of ["schemata", "tables"]) {
      for (const cutAgain of [true, false]) {
        let asked = 0;
        const again: AskCatalog = async (text, params) => {
          if (!reads(text, part)) {
            return asking()(text, params);
          }
          asked += 1;
          const first = text.replace(/\n {2}AND \(.*\)$/m, "");
          const own = params.filter((_, at) => new RegExp(`:p${at + 1}\\b`).test(first));
          return { ...(await asking()(first, own)), truncated: asked === 1 || cutAgain };
        };
        expect({ part, cutAgain, asked: 2, ...(await listing(again)) }).toEqual({
          part,
          cutAgain,
          asked,
          pages: whole.pages,
          failed: expect.stringMatching(/gave some twice/),
        });
      }
    }
  });

  it("are left out where the catalog's and the schema's names are too long to be one", async () => {
    const [fits, longer] = ["x".repeat(250), "y".repeat(251)] as const;
    const schema = new InformationSchema()
      .add("schemata", ["main", fits], ["main", longer])
      .addTable("main", fits, "one")
      .addTable("main", longer, "two");
    standin.answer = schema.answer;
    const found = await listed(await connect());
    expect(names(found)).toEqual([`main.${fits}.one`]);
    // What is listed is a schema a question can name.
    expect(identifierSchema.safeParse(found[0]?.schema).success).toBe(true);
  });

  it("are asked for again in smaller parts where an answer was cut", async () => {
    const schema = new InformationSchema().add("schemata", ["main", "a"]);
    for (let n = 0; n < 7; n++) schema.addTable("main", "a", `t${n}`);
    // The service hands over at most three tables, or the columns of two, at once.
    standin.answer = (sent) => {
      const whole = schema.answer(sent);
      const most = / FROM tables|information_schema\.tables/.test(sent.text)
        ? 3
        : /information_schema\.columns/.test(sent.text)
          ? 4
          : Number.POSITIVE_INFINITY;
      const rows = whole.rows ?? [];
      return rows.length <= most
        ? whole
        : { ...whole, rows: rows.slice(0, most), manifest: { truncated: true } };
    };
    const tables = await listed(await connect());
    expect(names(tables)).toEqual(Array.from({ length: 7 }, (_, n) => `main.a.t${n}`));
    expect(tables.map(({ columns }) => columns.length)).toEqual([2, 2, 2, 2, 2, 2, 2]);
  });

  it("stop being listed when the sync is stopped", async () => {
    standin.answer = () => ({ before: ["PENDING"], forever: true });
    const connection = await connect();
    const controller = new AbortController();
    const work = failure(listed(connection, { signal: controller.signal }));
    await until(() => standin.count("GET ") > 0);
    controller.abort();
    expect((await work).code).toBe("query-cancelled");
    await until(() => standin.cancelled(standin.statements[0]?.id ?? ""));
  });
});

describe("testing a Databricks connection", () => {
  const service = (extra: (sent: SentStatement) => Outcome | undefined = () => undefined) => {
    standin.answer = (sent) =>
      extra(sent) ??
      (sent.text.includes("current_version")
        ? { columns: [["dbsql_version", "STRING"]], rows: [["2026.45"]] }
        : { columns: [["one", "INT"]], rows: [["1"]] });
  };

  it("says the version, and fetches a result as a question's is", async () => {
    service();
    expect(await (await connect()).test()).toEqual({ version: "Databricks SQL 2026.45" });
    expect(standin.count("GET storage")).toBe(1);
    const refused = await connect({}, contextWith({ allowedHosts: [WORKSPACE] }));
    expect(await failure(refused.test())).toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(/cloud storage at 127\.0\.0\.1/),
    });
    const inline = await connect(
      { results: "workspace" },
      contextWith({ allowedHosts: [WORKSPACE] }),
    );
    expect(await inline.test()).toEqual({ version: "Databricks SQL 2026.45" });
  });

  it("names a catalog that is not there, or that the account may not see", async () => {
    service(({ text }) =>
      text.includes(".catalogs")
        ? { columns: [["catalog_name", "STRING"]], rows: [["main"]] }
        : undefined,
    );
    const connection = await connect({ catalogs: "main\nmarketing" });
    expect(await failure(connection.test())).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/no catalog named "marketing".*USE CATALOG/),
    });
  });
});
