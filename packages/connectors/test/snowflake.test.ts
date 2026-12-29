import { execFileSync } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { type FormValue, NoviError } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { READ_SLACK } from "../src/batch-bytes.ts";
import { AnswerReader } from "../src/drivers/snowflake/answer.ts";
import { clusteredBy, SHOWN_ROWS } from "../src/drivers/snowflake/catalog.ts";
import type { SnowflakeOptions } from "../src/drivers/snowflake/driver.ts";
import { Secrets } from "../src/drivers/snowflake/secrets.ts";
import { readPrivateKey, Tokens } from "../src/drivers/snowflake/sign-in.ts";
import {
  type ApiColumn,
  resultTypeName,
  snowflakeBaseType,
  snowflakeTemporalStorage,
  valueReader,
} from "../src/drivers/snowflake/types.ts";
import {
  type ConnectContext,
  type Connection,
  collect,
  type IntrospectedTable,
  NO_ROOM,
  type RunHandle,
  type RunOptions,
  type StopOutcome,
  snowflakeDriver,
  TOO_LONG,
} from "../src/index.ts";
import { DIALECT_SETTINGS, keyPair } from "./engines/snowflake.ts";
import { contextFor } from "./support/languages.ts";
import { localhostLookup } from "./support/loopback.ts";
import { pauses, shortMargin, waits } from "./support/quick-pauses.ts";
import { RecordingRoom } from "./support/room.ts";
import {
  catalogAnswer,
  type FixtureCatalog,
  type FixtureTable,
} from "./support/snowflake-fixture.ts";
import {
  type Arrived,
  type Cell,
  type Fault,
  type Script,
  type Scripted,
  type StandIn,
  type StandInOptions,
  type Submitted,
  startStandIn,
} from "./support/snowflake-standin.ts";
import { valueAt } from "./support/values.ts";

vi.mock("node:timers/promises", async (original) =>
  (await import("./support/quick-pauses.ts")).quickTimers(await original()),
);
shortMargin();

/**
 * The Snowflake driver against a stand-in for its SQL API, which checks
 * every request as the documentation says the service does
 * (`support/snowflake-standin.ts`). Nothing here runs on an account; the
 * conformance suite does where one is given (`engines/snowflake.ts`).
 */

const KEYS = keyPair();
const PUBLIC = createPublicKey(KEYS.publicKey);

const SETTINGS = {
  account: "myorg-my_account",
  user: "novi",
  privateKey: KEYS.privateKey,
  warehouse: "NOVI_WH",
  database: "SHOP",
  role: "NOVI_READER",
};

const context = (options: Parameters<typeof contextFor>[1] = {}): ConnectContext =>
  contextFor("snowflake", { session: { settings: DIALECT_SETTINGS }, ...options });

/** What a test started, to be ended after it. */
const open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const each of open.splice(0).reverse()) await each.close();
});

/**
 * A stand-in for the account of `SETTINGS`. The question a connection asks
 * before its first statement, of what its session is, is answered apart: a
 * test of it says otherwise (`SEEN`).
 */
async function standIn(options: Partial<StandInOptions> = {}): Promise<StandIn> {
  const started = await startStandIn({
    sessionsApart: true,
    account: SETTINGS.account,
    user: SETTINGS.user,
    publicKeys: [PUBLIC],
    script: () => undefined,
    ...options,
  });
  open.push(started);
  return started;
}

/** The question of the session among the other requests. */
const SEEN = { sessionsApart: false };

async function connect(
  to: StandIn,
  settings: FormValue = {},
  given: ConnectContext = context(),
  options: SnowflakeOptions = {},
): Promise<Connection> {
  const connection = await snowflakeDriver({ origin: to.origin, ...options }).connect(
    { ...SETTINGS, ...settings },
    given,
  );
  open.push(connection);
  return connection;
}

/** A connection whose session was already seen, for a run with too short a time limit to ask within. */
async function ready(to: StandIn): Promise<Connection> {
  const connection = await connect(to);
  await connection.test();
  return connection;
}

let runs = 0;
const nextId = () => `0193b000-0000-7000-8000-${String(++runs).padStart(12, "0")}`;
const run = (
  connection: Connection,
  text: string,
  options: Partial<RunOptions> = {},
  params: (string | number | boolean | null)[] = [],
) =>
  connection.run(
    { kind: "sql", text, params, kinds: params.map(() => "text" as const) },
    { runId: nextId(), signal: new AbortController().signal, timeoutMs: 600_000, ...options },
  );

const LIMITS = {
  maxRows: 1_000_000,
  maxBytes: 100_000_000,
  timeZone: "UTC",
  sourceTimeZone: "UTC",
};

/** The rows of a run as `collect` keeps them. */
async function rowsOf(handle: RunHandle): Promise<unknown[][]> {
  const result = await collect(handle, LIMITS);
  return Array.from({ length: result.rowCount }, (_, row) =>
    result.columns.map((column) => valueAt(column.data, row)),
  );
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

/** The error of a run read to its end. */
const runFailure = (connection: Connection, text = "SELECT 1", options?: Partial<RunOptions>) =>
  failure(
    (async () => {
      for await (const _ of (await run(connection, text, options)).batches) {
        // Read everything.
      }
    })(),
  );

const NUMBERS = (count: number, rest: object = {}): Scripted => ({
  columns: [{ name: "N", type: "FIXED", precision: 38, scale: 0 }],
  rows: { count, row: (index) => [String(index)] },
  ...rest,
});
const until = async (check: () => boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("It did not happen in time.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const isSubmission = (arrived: Arrived) =>
  arrived.method === "POST" && arrived.path === "/api/v2/statements";
const isCancel = (arrived: Arrived) => arrived.path.endsWith("/cancel");

describe("Snowflake's types", () => {
  const column = (type: string, about: Partial<ApiColumn> = {}): ApiColumn => ({
    name: "C",
    type,
    length: null,
    precision: null,
    scale: null,
    ...about,
  });

  it("are named as SQL writes them, and read by those names", () => {
    const cases: [ApiColumn, string, string, string | null][] = [
      [column("fixed", { precision: 38, scale: 0 }), "NUMBER(38,0)", "integer", null],
      [column("FIXED", { precision: 12, scale: 2 }), "NUMBER(12,2)", "decimal", null],
      [column("real"), "FLOAT", "float", null],
      [column("decfloat"), "DECFLOAT(38)", "decimal", null],
      [column("text", { length: 16 }), "VARCHAR(16)", "string", null],
      [column("boolean"), "BOOLEAN", "boolean", null],
      [column("date"), "DATE", "date", "date"],
      [column("time", { scale: 9 }), "TIME(9)", "time", null],
      [column("timestamp_ntz", { scale: 3 }), "TIMESTAMP_NTZ(3)", "datetime", "local"],
      [column("timestamp_ltz", { scale: 9 }), "TIMESTAMP_LTZ(9)", "datetime", "instant"],
      [column("timestamp_tz", { scale: 9 }), "TIMESTAMP_TZ(9)", "datetime", "instant"],
      [column("binary", { length: 8 }), "BINARY(8)", "binary", null],
      [column("variant"), "VARIANT", "json", null],
      [column("array"), "ARRAY", "json", null],
      [column("geography"), "GEOGRAPHY", "json", null],
      [column("uuid"), "UUID", "string", null],
      [column("something_new"), "SOMETHING_NEW", "unknown", null],
    ];
    for (const [given, name, base, storage] of cases) {
      const databaseType = resultTypeName(given);
      expect({
        databaseType,
        base: snowflakeBaseType(databaseType),
        storage: snowflakeTemporalStorage(databaseType),
      }).toEqual({ databaseType: name, base, storage });
    }
  });

  it("are read from the text the API writes, exactly", () => {
    const cases: [string, string, unknown][] = [
      [
        "NUMBER(38,0)",
        "99999999999999999999999999999999999999",
        "99999999999999999999999999999999999999",
      ],
      ["NUMBER(12,2)", "-0.10", "-0.10"],
      ["DECFLOAT(38)", "1.5E+100", "1.5E+100"],
      ["FLOAT", "0.30000000000000004", 0.30000000000000004],
      ["FLOAT", "1e-7", 1e-7],
      ["FLOAT", "inf", Number.POSITIVE_INFINITY],
      ["FLOAT", "-inf", Number.NEGATIVE_INFINITY],
      ["FLOAT", "NaN", Number.NaN],
      ["BOOLEAN", "true", true],
      ["BOOLEAN", "false", false],
      ["DATE", "2020-01-01", "2020-01-01"],
      ["DATE", "0000-12-31", "0000-12-31"],
      ["DATE", "-0044-03-15", "-000044-03-15"],
      ["DATE", "10000-01-01", "+010000-01-01"],
      ["TIME(9)", "23:01:59.000000000", "23:01:59"],
      ["TIME(9)", "00:00:00.120000000", "00:00:00.12"],
      ["TIMESTAMP_NTZ(9)", "2021-01-28 22:09:37.123456789", "2021-01-28 22:09:37.123456789"],
      ["TIMESTAMP_NTZ(9)", "1969-12-31 23:59:59.500000000", "1969-12-31 23:59:59.5"],
      ["TIMESTAMP_LTZ(9)", "2021-01-28 22:09:37.123999999 +00:00", 1611871777123],
      // The first second of 1970, and the last nanosecond before it.
      ["TIMESTAMP_LTZ(9)", "1970-01-01 00:00:01.000000000 +00:00", 1000],
      ["TIMESTAMP_LTZ(9)", "1969-12-31 23:59:59.999999999 +00:00", -1],
      ["TIMESTAMP_LTZ(9)", "0001-01-01 00:00:00.000000000 +00:00", Date.parse("0001-01-01")],
      ["TIMESTAMP_TZ(9)", "2021-03-19 09:06:59.000000000 -08:00", 1616173619000],
      ["TIMESTAMP_TZ(9)", "2021-03-19 22:36:59.000000000 +05:30", 1616173619000],
      ["BINARY(8)", "0102ff", { byteLength: 3 }],
      ["VARIANT", '{"a": 1}', '{"a": 1}'],
      ["VARCHAR(16)", "", ""],
    ];
    for (const [type, written, value] of cases) {
      expect({ type, written, value: valueReader(type)(written) }).toEqual({
        type,
        written,
        value,
      });
    }
    expect(valueReader("DATE")(null)).toBeNull();
  });

  it("refuse text they cannot be, without repeating it", () => {
    for (const type of ["DATE", "FLOAT", "BOOLEAN", "TIME(9)", "TIMESTAMP_TZ(9)", "BINARY(8)"]) {
      expect(() => valueReader(type)("a person's secret"), type).toThrow(type);
      expect(() => valueReader(type)("a person's secret"), type).not.toThrow(/secret/);
      expect(() => valueReader(type)(7), type).toThrow(type);
    }
  });

  it("of time are read in the one form they are asked for in", () => {
    for (const [type, written] of [
      // What the API writes unasked: seconds, and nanoseconds, and days.
      ["TIMESTAMP_LTZ(9)", "1.000000000"],
      ["TIMESTAMP_LTZ(9)", "1000000000"],
      ["TIMESTAMP_NTZ(9)", "1611871777123456789"],
      ["TIMESTAMP_TZ(9)", "1616173619.000000000 960"],
      ["TIME(9)", "82919.000000000"],
      ["DATE", "18262"],
      ["DATE", "2021-02-29"],
      ["DATE", "2021-13-01"],
      ["TIME(9)", "24:00:00.000000000"],
      ["TIME(9)", "10:00:00"],
      ["TIMESTAMP_NTZ(9)", "2021-01-28 22:09:37.123456789 +00:00"],
      ["TIMESTAMP_LTZ(9)", "2021-01-28 22:09:37.123456789"],
      ["TIMESTAMP_LTZ(9)", "2021-01-28T22:09:37.123456789 +00:00"],
    ] as const) {
      expect(() => valueReader(type)(written), `${type} ${written}`).toThrow(type);
    }
  });
});

describe("a clustering key", () => {
  const columns = new Set(["REGION", "day", "AT", 'a"b']);
  it.each([
    ["LINEAR(region, AT)", ["REGION", "AT"]],
    ['LINEAR("day", REGION)', ["day", "REGION"]],
    ['("a""b")', ['a"b']],
    // An expression ends what the table is known to be sorted by.
    ["LINEAR(region, TO_DATE(at))", ["REGION"]],
    ["LINEAR(SUBSTRING(region, 0, 2), at)", []],
    ["LINEAR(elsewhere, at)", []],
    ["", []],
    [null, []],
  ])("%s names the columns it begins with", (key, names) => {
    expect(clusteredBy(key, columns)).toEqual(names);
  });
});

describe("signing in to Snowflake", () => {
  const claims = (token: string) =>
    JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
  const signer = (account: string, now: () => number) =>
    new Tokens({ account, user: "novi", key: readPrivateKey(KEYS.privateKey, undefined) }, now);

  it("names the account and the user as Snowflake compares them", () => {
    for (const [account, name] of [
      ["myorg-my_account", "MYORG-MY_ACCOUNT"],
      ["xy12345", "XY12345"],
      ["xy12345.us-east-2.aws", "XY12345"],
    ] as const) {
      const { sub, iss } = claims(signer(account, () => 0).token());
      expect(sub).toBe(`${name}.NOVI`);
      expect(iss).toMatch(new RegExp(`^${name}\\.NOVI\\.SHA256:[A-Za-z0-9+/]{43}=$`));
    }
  });

  it("makes another token long before Snowflake would refuse the last", () => {
    let now = 1_800_000_000_000;
    const tokens = signer("myorg-myaccount", () => now);
    const first = tokens.token();
    expect(claims(first)).toMatchObject({ iat: 1_800_000_000, exp: 1_800_000_300 });
    now += 29_000;
    expect(tokens.token()).toBe(first);
    now += 1000;
    const second = tokens.token();
    expect(claims(second).iat).toBe(1_800_000_030);
    // A clock set back: the last token's time would be in the future.
    now -= 10_000;
    expect(claims(tokens.token()).iat).toBe(1_800_000_020);
  });

  it("takes any token of its own out of text, however long ago it was made", () => {
    let now = 1_800_000_000_000;
    // Names of every length, so that the claims before the time end at each place of base64's groups.
    for (const user of ["n", "no", "nov", "noví"]) {
      const key = readPrivateKey(KEYS.privateKey, undefined);
      const tokens = new Tokens({ account: "myorg-myaccount", user, key }, () => now);
      const first = tokens.token();
      now += 86_400_000;
      const second = tokens.token();
      expect(second).not.toBe(first);
      expect(first.startsWith(tokens.mark)).toBe(true);
      expect(second.startsWith(tokens.mark)).toBe(true);
      expect(tokens.strip(`Invalid [${first}], "${second}"; ${first}`)).toBe(
        'Invalid [[hidden]], "[hidden]"; [hidden]',
      );
      expect(tokens.strip("Nothing of the kind.")).toBe("Nothing of the kind.");
    }
  });

  const encrypted = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: {
      type: "pkcs8",
      format: "pem",
      cipher: "aes-256-cbc",
      passphrase: "open sesame",
    },
  });

  it("opens a key with its passphrase", () => {
    expect(readPrivateKey(encrypted.privateKey, "open sesame").asymmetricKeyType).toBe("rsa");
  });

  it("says what is wrong with a key, and nothing of what it holds", () => {
    const elliptic = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const cases: [string, string | undefined, RegExp][] = [
      [encrypted.privateKey, undefined, /is encrypted\. Enter its passphrase/],
      [encrypted.privateKey, "wrong", /passphrase does not open/],
      [KEYS.publicKey, undefined, /This is the public key/],
      [elliptic.privateKey, undefined, /RSA key/],
      [keyPair(1024).privateKey, undefined, /2048 bits/],
      ["not a key at all", undefined, /Paste the whole file/],
      [KEYS.privateKey.split("\n").slice(0, 5).join("\n"), undefined, /Paste the whole file/],
    ];
    for (const [pem, passphrase, message] of cases) {
      let error: unknown;
      try {
        readPrivateKey(pem, passphrase);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toMatchObject({
        code: "invalid-request",
        message: expect.stringMatching(message),
      });
      expect(String(error)).not.toContain(pem.split("\n")[1] ?? pem);
    }
  });
});

describe("an answer of the SQL API", () => {
  const ANSWER = JSON.stringify({
    statementHandle: "01b2",
    code: "090001",
    resultSetMetaData: {
      numRows: 3,
      partitionInfo: [{ rowCount: 3 }],
      rowType: [
        { name: 'a "quoted" name', type: "text", length: 5, nullable: true },
        { name: "B", type: "fixed", precision: 38, scale: 0 },
      ],
    },
    data: [
      ['brackets ] } , [ { and \\ "quotes"', "1"],
      ["héllo 🎉", null],
      ["", "3"],
    ],
    message: "done",
    stats: { numRows: [1, { a: "]" }] },
  });
  const NO_SECRETS = new Secrets("the start of every token", "", undefined);
  const reader = (text: string, size: number, room?: RecordingRoom) => {
    const bytes = Buffer.from(text);
    const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
      bytes.subarray(index * size, (index + 1) * size),
    );
    room?.first();
    return new AnswerReader(Readable.from(pieces, { objectMode: true }), NO_SECRETS, room);
  };
  const rowsIn = async (from: AnswerReader) => {
    const rows: unknown[] = [];
    for (;;) {
      const row = await from.row(10_000);
      if (row === null || typeof row === "symbol") return rows;
      rows.push(row);
    }
  };

  it("is read whatever pieces it arrives in", async () => {
    for (const size of [1, 2, 3, 7, 64, 100_000]) {
      const answer = reader(ANSWER, size);
      const head = await answer.head();
      expect(head.rows).toBe(true);
      expect(answer.handle).toBe("01b2");
      expect(head.description?.columns.map((column) => column.name)).toEqual([
        'a "quoted" name',
        "B",
      ]);
      expect(head.description).toMatchObject({ rowCount: 3, partitions: [3] });
      expect(await rowsIn(answer)).toEqual(JSON.parse(ANSWER).data);
      expect(answer.code).toBe("090001");
    }
  });

  it("passes over rows that come before what describes them", async () => {
    const turned = '{"data":[["1"],["]"]],"resultSetMetaData":{"numRows":2,"rowType":[]}}';
    const answer = reader(turned, 5);
    expect(await answer.head()).toMatchObject({ rows: false, description: { columns: [] } });
    // Described by another answer, the rows are taken where they come.
    const again = reader(turned, 5);
    expect((await again.head(true)).rows).toBe(true);
    expect(await rowsIn(again)).toEqual([["1"], ["]"]]);
  });

  it("that stops before its end is not a result", async () => {
    for (const cut of [10, 200, ANSWER.indexOf('"héllo') + 3, ANSWER.length - 1]) {
      const answer = reader(ANSWER.slice(0, cut), 50);
      await expect(
        (async () => {
          await answer.head();
          await rowsIn(answer);
        })(),
        String(cut),
      ).rejects.toMatchObject({ code: "query-failed" });
    }
  });

  it("that is no JSON is refused without being quoted", async () => {
    for (const text of ["<html>a proxy's page</html>", '["1"]', '{"data" "a"}']) {
      const error = await failure(reader(text, 50).head());
      expect(error.message).toMatch(/cannot read/);
      expect(JSON.stringify(error.toBody())).not.toContain("proxy's page");
    }
  });

  it("that says a thing twice, does not count its rows, or goes on after its end is refused", async () => {
    const described = '"resultSetMetaData":{"numRows":1,"rowType":[]}';
    for (const text of [
      `{${described},"data":[["1"]],"data":[["2"]]}`,
      `{${described},${described},"data":[["1"]]}`,
      `{"code":"090001",${described},"data":[["1"]],"code":"000604"}`,
      `{${described},"data":[["1"]]} and more`,
      `{${described},"data":[["1"]]}{}`,
      '{"resultSetMetaData":{"rowType":[]},"data":[["1"]]}',
      '{"resultSetMetaData":{"numRows":1,"rowType":[],"partitionInfo":[{}]},"data":[["1"]]}',
      '{"resultSetMetaData":{"numRows":1,"rowType":[],"partitionInfo":[]},"data":[["1"]]}',
      '{"resultSetMetaData":{"numRows":1,"rowType":[],"format":"arrowv1"},"data":[["1"]]}',
    ]) {
      for (const size of [7, 10_000]) {
        const answer = reader(text, size);
        const error = await failure(answer.head().then(() => rowsIn(answer)));
        expect(error.message, text).toMatch(/cannot read/);
      }
    }
    // Blanks may follow.
    const answer = reader(`{${described},"data":[["1"]]}\r\n `, 7);
    await answer.head();
    expect(await rowsIn(answer)).toEqual([["1"]]);
  });

  it("is refused where a part nothing is made of is not one JSON value, whatever it would hide", async () => {
    const described = '"resultSetMetaData":{"numRows":1,"rowType":[]}';
    const rows = '"data":[["1"]]';
    const failed = '"code":"000604"';
    for (const text of [
      // No comma, so that what follows could be taken along: outside a value, and inside one.
      `{"message":"done" ${failed},${described},${rows}}`,
      `{"stats":{"a":1} ${failed},${described},${rows}}`,
      `{"stats":[1 ${failed}],${described},${rows}}`,
      `{"stats":{"a":1 "b":{${failed}}},${described},${rows}}`,
      `{${described},${rows} ${failed}}`,
      `{${described},${rows},"message":"done" ${failed}}`,
      // No value, half of one, and brackets that do not match.
      `{"stats":,${described},${rows}}`,
      `{"stats":tru,${described},${rows}}`,
      `{"stats":[1},${described},${rows}}`,
      `{"message":"\\x",${described},${rows}}`,
      // Rows that come before what describes them, and are asked for again.
      `{"data":[["1"] ["2"]],${described}}`,
      `{"data":[["1"],],${described}}`,
      `{"data":[["1" "2"]],${described}}`,
      // Something else than the text the API gives.
      `{"code":604,${described},${rows}}`,
      `{"code":{"error":"000604"},${described},${rows}}`,
      `{${described},${rows},"statementHandle":["01b2"]}`,
    ]) {
      for (const size of [1, 7, 10_000]) {
        const answer = reader(text, size);
        const error = await failure(answer.head().then(() => rowsIn(answer)));
        expect(error.message, text).toMatch(/cannot read/);
      }
    }
  });

  it("is read past to its end without keeping any of it", async () => {
    const long = "x".repeat(4 * READ_SLACK);
    const text = `{"message":"${long}","resultSetMetaData":{"numRows":2,"rowType":[]},"data":[["${long}"],["\\"]"]],"code":"090001","statementHandle":"01b2"}`;
    const room = new RecordingRoom(2 * READ_SLACK);
    const answer = reader(text, 1000, room);
    expect((await answer.head()).rows).toBe(true);
    await answer.toEnd();
    expect(answer).toMatchObject({ code: "090001", handle: "01b2", held: 0 });
    expect(room.peak).toBeLessThan(READ_SLACK);
    // Held to be JSON all the same.
    for (const wrong of ['["1" "2"]', "[1}", '["\\x"]', '["1"] "code":"000604"']) {
      const described = '"resultSetMetaData":{"numRows":1,"rowType":[]}';
      const bad = reader(`{${described},"data":[${wrong}]}`, 7);
      await bad.head();
      expect((await failure(bad.toEnd())).message, wrong).toMatch(/cannot read/);
    }
  });

  it("gives no row longer than it was asked for, and is read past it to its end all the same", async () => {
    const long = `{"resultSetMetaData":{"numRows":3,"rowType":[]},"data":[["1"],["${"x".repeat(5000)}"],["3"]],"code":"000604"}`;
    const answer = reader(long, 100);
    await answer.head();
    expect(await answer.row(1000)).toEqual(["1"]);
    expect(await answer.row(1000)).toBe(TOO_LONG);
    expect(answer.held).toBe(0);
    // One row was left, and what follows the rows is known.
    expect(await answer.toEnd()).toBe(1);
    expect(answer.code).toBe("000604");
  });

  it("counts a row in its room as it is kept, and drops one the room cannot take", async () => {
    const width = 3 * READ_SLACK;
    const text = `{"resultSetMetaData":{"numRows":1,"rowType":[]},"data":[["${"x".repeat(width)}"]]}`;
    const room = new RecordingRoom(10 * READ_SLACK);
    const answer = reader(text, 16_384, room);
    await answer.head();
    expect(await answer.row(Number.POSITIVE_INFINITY)).toEqual(["x".repeat(width)]);
    expect(room.peak).toBeGreaterThan(width - 16_384);
    expect(room.taken).toBe(0);
    // Room for a piece is asked for before it is read: refused, the rest stays where it is.
    const refusing = new RecordingRoom(2 * READ_SLACK, { grant: "refuse" });
    const refused = reader(text, 16_384, refusing);
    await refused.head();
    await expect(refused.row(Number.POSITIVE_INFINITY)).rejects.toThrow("no room");
    expect(refusing.taken).toBe(0);
    // A piece in hand the room cannot take is dropped, its size kept.
    const small = new RecordingRoom(READ_SLACK, { grant: "refuse" });
    const dropped = reader(text, 2 * READ_SLACK, small);
    await dropped.head();
    expect(await dropped.row(Number.POSITIVE_INFINITY)).toBe(NO_ROOM);
    expect(dropped.dropped).toBeGreaterThan(READ_SLACK);
    expect(small.taken).toBe(0);
    // What is only read past needs no room.
    expect(await dropped.toEnd()).toBe(0);
    expect(small.taken).toBe(0);
  });
});

describe("a statement sent to Snowflake", () => {
  it("says who asks, where, for how long, and with which values", async () => {
    vi.restoreAllMocks(); // The margin as it is.
    const service = await standIn({ script: () => NUMBERS(1) });
    const connection = await connect(service);
    const runId = nextId();
    const handle = await run(
      connection,
      "SELECT ?, ?, ?, ?, ?",
      { runId, timeoutMs: 600_000, maxRows: 500 },
      ["O'Brien; DROP TABLE x", 42, 1.5, true, null],
    );
    expect(await rowsOf(handle)).toEqual([[0]]);
    const [submitted, asked] = service.requests;
    expect(submitted?.path).toBe("/api/v2/statements");
    expect(submitted?.query.get("async")).toBe("true");
    expect(JSON.parse(submitted?.body ?? "")).toEqual({
      // The text as it was given: no value is in it.
      statement: "SELECT ?, ?, ?, ?, ?",
      // The run's limit and a twentieth more, in seconds.
      timeout: 630,
      database: "SHOP",
      warehouse: "NOVI_WH",
      role: "NOVI_READER",
      bindings: {
        1: { type: "TEXT", value: "O'Brien; DROP TABLE x" },
        2: { type: "FIXED", value: "42" },
        3: { type: "REAL", value: "1.5" },
        4: { type: "BOOLEAN", value: "true" },
        5: { type: "TEXT", value: null },
      },
      parameters: {
        timezone: "UTC",
        date_output_format: "UUUU-MM-DD",
        time_output_format: "HH24:MI:SS.FF9",
        timestamp_ntz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9",
        timestamp_ltz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9 TZH:TZM",
        timestamp_tz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9 TZH:TZM",
        multi_statement_count: "1",
        client_result_chunk_size: 16,
        query_tag: `novi-run-${runId}`,
        rows_per_resultset: 500,
      },
    });
    // Named by what Snowflake calls it, so an administrator finds it in the query history.
    expect(handle.engineId).toBe(service.statements[0]?.handle);
    expect(asked?.path).toBe(`/api/v2/statements/${handle.engineId}`);
    // Neither the key nor its passphrase ever leaves.
    const sent = JSON.stringify(service.requests.map(({ headers, body }) => [headers, body]));
    expect(sent).not.toContain("PRIVATE KEY");
  });

  it("binds a double as one, whole or past the digits an exact number has", async () => {
    const service = await standIn({ script: () => NUMBERS(1) });
    const connection = await connect(service);
    const values = [1e300, -1e300, 5e-324, 2, 2 ** 53, Number.MAX_SAFE_INTEGER];
    const handle = await connection.run(
      {
        kind: "sql",
        text: "SELECT ?, ?, ?, ?, ?, ?",
        params: values,
        kinds: ["number", "number", "number", "number", "number", "integer"],
      },
      { runId: nextId(), signal: new AbortController().signal, timeoutMs: 600_000 },
    );
    expect(await rowsOf(handle)).toEqual([[0]]);
    const { bindings } = JSON.parse(service.requests[0]?.body ?? "");
    expect(Object.values(bindings)).toEqual([
      { type: "REAL", value: "1e+300" },
      { type: "REAL", value: "-1e+300" },
      { type: "REAL", value: "5e-324" },
      { type: "REAL", value: "2" },
      { type: "REAL", value: "9007199254740992" },
      { type: "FIXED", value: "9007199254740991" },
    ]);
  });

  it("holds no connection while it runs, and is asked after less and less often", async () => {
    const service = await standIn({
      script: () => NUMBERS(1, { runsFor: Number.POSITIVE_INFINITY, asks: 14 }),
    });
    const connection = await connect(service);
    pauses.length = 0;
    expect(await rowsOf(await run(connection, "SELECT 1"))).toEqual([[0]]);
    const polls = service.requests.filter((each) => each.method === "GET").length;
    expect(polls).toBe(15);
    // After any made for the session the statement runs in, which is asked for first.
    expect(pauses.slice(-15)).toEqual(waits(15, { first: 60, growth: 1.5, longest: 2000 }));
    // One after another on the same connection, none waiting on it for the statement.
    expect(new Set(service.requests.map((each) => each.connection)).size).toBe(1);
  });

  it("is run once, however often its request is lost", async () => {
    let lost = 0;
    const service = await standIn({
      script: () => NUMBERS(3),
      fault: (arrived) => (isSubmission(arrived) && lost++ < 2 ? "reset" : undefined),
    });
    const connection = await connect(service);
    expect(await rowsOf(await run(connection, "SELECT 1"))).toHaveLength(3);
    const submissions = service.requests.filter(isSubmission);
    expect(submissions).toHaveLength(3);
    expect(new Set(submissions.map((each) => each.query.get("requestId"))).size).toBe(1);
    expect(submissions.map((each) => each.query.get("retry"))).toEqual([null, "true", "true"]);
    expect(service.statements).toHaveLength(1);
  });

  it("waits and is sent again where Snowflake is too busy, and says so in the end", async () => {
    let busy = 2;
    const service = await standIn({
      script: () => NUMBERS(1),
      fault: (arrived) =>
        isSubmission(arrived) && busy-- > 0
          ? { status: 429, body: { code: "390505", message: "Too many requests." } }
          : undefined,
    });
    const connection = await connect(service);
    expect(await rowsOf(await run(connection, "SELECT 1"))).toHaveLength(1);
    busy = Number.POSITIVE_INFINITY;
    const error = await runFailure(connection);
    expect(error).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/too busy.*Try again/),
    });
    expect(service.statements).toHaveLength(1);
  });

  it("still runs where a question after it is answered as one too many", async () => {
    let times = 0;
    const service = await standIn({
      script: () => NUMBERS(1),
      fault: (arrived) =>
        arrived.method === "GET" && times++ < 6
          ? { status: 429, body: { code: "333334", message: "Still running." } }
          : undefined,
    });
    // More often than a request that is refused would be sent.
    expect(await rowsOf(await run(await connect(service), "SELECT 1"))).toHaveLength(1);
  });

  it("is refused before it is sent unless it is one statement that reads", async () => {
    const service = await standIn({ script: () => NUMBERS(1) });
    const connection = await connect(service);
    const cases: [string, RegExp][] = [
      ["DELETE FROM t", /This DELETE statement would change/],
      ["CALL refresh()", /CALL/],
      ["USE ROLE ACCOUNTADMIN", /USE/],
      ["ALTER SESSION SET TIMEZONE = 'UTC'", /ALTER/],
      ["EXECUTE IMMEDIATE 'DROP TABLE t'", /EXECUTE/],
      ["COPY INTO @stage FROM t", /COPY/],
      ["WITH a AS (SELECT 1) DELETE FROM t", /would change/],
      ["WITH p AS PROCEDURE () RETURNS INT LANGUAGE SQL AS 'RETURN 1' CALL p()", /would change/],
      ["SELECT 1 ->> INSERT INTO t SELECT * FROM $1", /piped/],
      ["SELECT 1; SELECT 2", /one statement at a time/],
      ["SELECT 1 // it\n FROM t", /Write a comment with --/],
      ["SELECT $a$ ; DROP TABLE t; $a$", /no strings between/],
      ["SELECT * FROM TABLE(RESULT_SCAN('01b71944'))", /earlier questions/],
      ["SELECT * FROM TABLE ( result_scan /* the last */ ( LAST_QUERY_ID() ) ) AS r", /earlier/],
      ["WITH r AS (SELECT * FROM TABLE(Result_Scan(-1))) SELECT * FROM r", /earlier questions/],
      [`SELECT * FROM TABLE("RESULT_SCAN"('01b71944'))`, /earlier questions/],
      ["SELECT * FROM TABLE(IDENTIFIER('RESULT_SCAN')('01b71944'))", /named with IDENTIFIER/],
      ["", /no statement/],
    ];
    for (const [text, message] of cases) {
      const error = await failure(run(connection, text));
      expect({ text, code: error.code }).toEqual({ text, code: "invalid-query" });
      expect(error.message).toMatch(message);
    }
    expect(service.requests).toHaveLength(0);
    for (const text of [
      "SELECT 1",
      "(SELECT 1) UNION ALL (SELECT 2)",
      "WITH a AS (SELECT 1) SELECT * FROM a",
      "SHOW TABLES",
      "DESCRIBE TABLE t",
      "DESC TABLE t",
      "EXPLAIN SELECT 1",
      "SELECT $$it's ; one$$",
      // A backslash keeps the quote after it in the string.
      "SELECT 'it\\' ; one'",
      "SELECT 1; -- done",
      // The name of something else, or only text.
      `SELECT "RESULT_SCAN" FROM "PUBLIC"."RESULT_SCAN"`,
      "SELECT 'TABLE(RESULT_SCAN(-1))' -- RESULT_SCAN\n/* RESULT_SCAN */",
      "SELECT results_scanned FROM t",
      "SELECT * FROM IDENTIFIER('T') AS t (a)",
    ]) {
      expect(await rowsOf(await run(connection, text)), text).toHaveLength(1);
    }
  });
});

describe("the rows of a statement", () => {
  it("come partition after partition, each asked for once the last was read", async () => {
    const service = await standIn({ script: () => NUMBERS(25_000, { partitionRows: 10_000 }) });
    const connection = await connect(service);
    const rows = await rowsOf(await run(connection, "SELECT 1"));
    expect(rows).toHaveLength(25_000);
    expect(rows.every(([value], index) => value === index)).toBe(true);
    expect(service.requests.map((each) => each.query.get("partition"))).toEqual([
      null,
      null,
      "1",
      "2",
    ]);
  });

  it("past what the run may read are never asked for", async () => {
    const wide = "x".repeat(1000);
    const service = await standIn({
      script: () => ({
        columns: [{ name: "T", type: "TEXT" }],
        rows: { count: 1_000_000, row: () => [wide] },
        partitionRows: 100,
      }),
    });
    const connection = await connect(service);
    const sent: Promise<StopOutcome>[] = [];
    const handle = await run(connection, "SELECT 1", {
      maxBytes: 250_000,
      lingering: (stopped) => sent.push(stopped),
    });
    const result = await collect(handle, { ...LIMITS, maxBytes: 250_000 });
    expect(result.truncated).toBe(true);
    expect(result.rowCount).toBeGreaterThan(200);
    // Three of ten thousand.
    expect(service.requests.filter((each) => each.query.has("partition"))).toHaveLength(2);
    // It had ended at Snowflake: there was nothing to stop.
    expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    expect(service.requests.some(isCancel)).toBe(false);
  });

  it("end as cut where the limit Snowflake was given is reached", async () => {
    const service = await standIn({ script: () => NUMBERS(5000) });
    const connection = await connect(service);
    const read = async (maxRows: number) => {
      const iterator = (await run(connection, "SELECT 1", { maxRows })).batches[
        Symbol.asyncIterator
      ]();
      let rows = 0;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return { rows, end: next.value };
        rows += next.value.length;
      }
    };
    expect(await read(100)).toEqual({ rows: 100, end: { complete: false, cut: "rows" } });
    expect(await read(5001)).toEqual({ rows: 5000, end: { complete: true } });
  });

  it("are as many as the run may have, whatever limit the account or the user has", async () => {
    const service = await standIn({ script: () => NUMBERS(50), rowsPerResultset: 10 });
    const connection = await connect(service);
    for (const [options, rows, truncated] of [
      [{}, 50, false],
      [{ maxRows: 20 }, 20, true],
    ] as const) {
      const result = await collect(await run(connection, "SELECT 1", options), LIMITS);
      expect([result.rowCount, result.truncated]).toEqual([rows, truncated]);
    }
  });

  it("past the run's own limit are given to no one, though Snowflake sends them", async () => {
    // In the answer that holds the limit's last row, and in partitions after it.
    for (const partitionRows of [10, 2]) {
      const service = await standIn({
        script: () => NUMBERS(6, { partitionRows }),
        ignoresRowLimit: true,
      });
      const sent: Promise<StopOutcome>[] = [];
      const { batches } = await run(await connect(service), "SELECT 1", {
        maxRows: 2,
        lingering: (stopped) => sent.push(stopped),
      });
      const rows: unknown[][] = [];
      let last = await batches[Symbol.asyncIterator]().next();
      for (; !last.done; last = await batches[Symbol.asyncIterator]().next()) {
        rows.push(...last.value);
      }
      expect(rows).toEqual([["0"], ["1"]]);
      expect(last.value).toEqual({ complete: false, cut: "rows" });
      expect(service.requests.some((each) => each.query.has("partition"))).toBe(false);
      expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    }
  });

  it("are a result only where the answer is this statement's, whole, and a success", async () => {
    const other = "01b71944-0001-b181-0000-0129032279f6";
    const refused = "query-failed";
    const cases: [string, string, (text: string, partition: string | null) => string][] = [
      [
        "another statement's",
        refused,
        (text) => text.replace(/"statementHandle":"[^"]*"/, `"statementHandle":"${other}"`),
      ],
      [
        "another statement's partition",
        refused,
        (text, partition) =>
          partition === null ? text : text.replace(/\}$/, `,"statementHandle":"${other}"}`),
      ],
      ["a row more", refused, (text) => text.replace('["1"]', '["1"],["1"]')],
      [
        "a row more in a later partition",
        refused,
        (text, partition) => (partition === "1" ? text.replace("]}", ',["9"]]}') : text),
      ],
      [
        "fewer in all than its partitions hold",
        refused,
        (text) => text.replace('"numRows":4', '"numRows":3'),
      ],
      [
        "more in all than its partitions hold",
        refused,
        (text) => text.replace('"numRows":4', '"numRows":5'),
      ],
      ["cancelled", "query-cancelled", (text) => text.replace('"090001"', '"000604"')],
      ["out of time", "query-timeout", (text) => text.replace('"090001"', '"000630"')],
      ["ended otherwise", refused, (text) => text.replace('"090001"', '"012345"')],
      ["of no code", refused, (text) => text.replace('"code":"090001",', "")],
      ["of no statement", refused, (text) => text.replace(/"statementHandle":"[^"]*",/, "")],
      ["followed by more", refused, (text) => `${text} more`],
      ["of a code that is no text", refused, (text) => text.replace('"090001"', "90001")],
      [
        "of a later partition that failed, said as no text",
        refused,
        (text, partition) => (partition === "1" ? text.replace(/\}$/, ',"code":604}') : text),
      ],
      [
        "without a comma before what it failed with",
        refused,
        (text, partition) =>
          partition === "1" ? text.replace(/\}$/, ',"message":"" "code":"000604"}') : text,
      ],
      [
        "cut in a value",
        refused,
        (text, partition) => (partition === "1" ? text.slice(0, 13) : text),
      ],
      ["a cell that is no text", refused, (text) => text.replace('["1"]', "[1]")],
      ["a cell of nothing", refused, (text) => text.replace('["1"]', "[{}]")],
      ["a row of no cell", refused, (text) => text.replace('["1"]', "[]")],
      ["a row of a cell more", refused, (text) => text.replace('["1"]', '["1",null]')],
    ];
    for (const [what, code, change] of cases) {
      const service = await standIn({
        script: () => NUMBERS(4, { partitionRows: 2 }),
        // The answers that hold rows alone.
        rewrite: (text, arrived) =>
          text.includes('"data":[') ? change(text, arrived.query.get("partition")) : text,
      });
      const error = await runFailure(await connect(service));
      expect({ what, code: error.code }).toEqual({ what, code });
    }
  });

  it("are refused where a later partition is of other columns, or the first given again", async () => {
    const described = (column: object, more: object[] = []) =>
      `{"resultSetMetaData":${JSON.stringify({ numRows: 4, rowType: [column, ...more] })},`;
    const own = { name: "N", type: "FIXED", precision: 38, scale: 0 };
    const first: { text?: string } = {};
    const cases: [string, string | null, (text: string) => string][] = [
      [
        "another name",
        "query-failed",
        (text) => text.replace("{", described({ ...own, name: "M" })),
      ],
      [
        "another type",
        "query-failed",
        (text) => text.replace("{", described({ ...own, type: "TEXT" })),
      ],
      [
        "other places",
        "query-failed",
        (text) => text.replace("{", described({ ...own, scale: 2 })),
      ],
      ["a column more", "query-failed", (text) => text.replace("{", described(own, [own]))],
      [
        "said after its rows",
        "query-failed",
        (text) => text.replace(/\}$/, `,${described({ ...own, name: "M" }).slice(1, -1)}}`),
      ],
      ["the same columns", null, (text) => text.replace("{", described(own))],
      ["the first again", "query-failed", () => first.text ?? ""],
    ];
    for (const [what, code, change] of cases) {
      const service = await standIn({
        script: () => NUMBERS(4, { partitionRows: 2 }),
        rewrite: (text, arrived) => {
          if (!text.includes('"data":[')) return text;
          if (arrived.query.get("partition") === "1") return change(text);
          first.text = text;
          return text;
        },
      });
      const work = run(await connect(service), "SELECT 1").then(rowsOf);
      if (code === null) expect(await work, what).toEqual([[0], [1], [2], [3]]);
      else expect({ what, code: (await failure(work)).code }).toEqual({ what, code });
    }
  });

  it("are asked for by number, each partition once, wherever an answer points", async () => {
    const service = await standIn({
      script: () => NUMBERS(6, { partitionRows: 2 }),
      rewrite: (text) =>
        text.replace(/"statementStatusUrl":"[^"]*"/, '"statementStatusUrl":"/api/v2/elsewhere"'),
    });
    expect(await rowsOf(await run(await connect(service), "SELECT 1"))).toHaveLength(6);
    const partitions = service.requests.flatMap((each) => each.query.get("partition") ?? []);
    expect(partitions).toEqual(["1", "2"]);
    expect(service.requests.some((each) => each.path.includes("elsewhere"))).toBe(false);
  });

  it("past those announced are handed to no one", async () => {
    // More than a batch of them, so a check at the end would come after the first was given.
    const service = await standIn({
      script: () => NUMBERS(5000),
      rewrite: (text) =>
        text.replace('"numRows":5000', '"numRows":2').replace('"rowCount":5000', '"rowCount":2'),
    });
    const error = await failure(run(await connect(service), "SELECT 1"));
    expect(error.code).toBe("query-failed");
  });

  it("are given, their columns too, only once their partition has said whose they are, whatever ends the reading", async () => {
    const other = "01b71944-0001-b181-0000-0129032279f6";
    const last = (text: string, more: string) => text.replace(/\}$/, `,${more}}`);
    // What only the end of an answer says, of the first partition and of a later one.
    const wrong: Record<string, (text: string, partition: string | null) => string> = {
      "another statement's": (text, partition) =>
        partition === null
          ? text.replace(/"statementHandle":"[^"]*"/, `"statementHandle":"${other}"`)
          : last(text, `"statementHandle":"${other}"`),
      cancelled: (text, partition) =>
        partition === null ? text.replace('"090001"', '"000604"') : last(text, '"code":"000604"'),
      "a row short": (text) => text.replace(/,\["\d*x*"\]\]/, "]"),
      "no JSON after a row": (text) => text.replace(/\["\d*x*"\]\]/, '["1" "2"]]'),
      "of other counts or columns": (text, partition) =>
        partition === null
          ? text.replace('"numRows":8', '"numRows":9')
          : last(
              text,
              '"resultSetMetaData":{"numRows":8,"rowType":[{"name":"OTHER","type":"TEXT"}]}',
            ),
    };
    const wide = "x".repeat(2 * READ_SLACK);
    const limits: Record<string, Partial<RunOptions>> = {
      none: {},
      "a row": { maxRows: 1 },
      "a few bytes": { maxBytes: 5 },
      "the bytes of a row": { maxBytes: 60 },
    };
    for (const [end, options] of Object.entries(limits)) {
      for (const [what, change] of Object.entries(wrong)) {
        const service = await standIn({
          // The third row of four is longer than what a limit of bytes lets be read.
          script: () => ({
            columns: [{ name: "T", type: "TEXT" }],
            rows: { count: 8, row: (at) => [at === 2 ? wide : String(at)] },
            partitionRows: 4,
          }),
          ignoresRowLimit: true,
          rewrite: (text, arrived) =>
            arrived.method === "GET" && !arrived.query.has("partition") ? change(text, null) : text,
        });
        const work = run(await connect(service), "SELECT 1", options);
        await expect(work, `${what}, cut by ${end}`).rejects.toBeInstanceOf(NoviError);
      }
    }
    // The rows of the first partition are its own; none of the second's are given.
    for (const [what, change] of Object.entries(wrong)) {
      const service = await standIn({
        script: () => NUMBERS(8, { partitionRows: 4 }),
        ignoresRowLimit: true,
        rewrite: (text, arrived) =>
          arrived.query.get("partition") === "1" ? change(text, "1") : text,
      });
      const { batches } = await run(await connect(service), "SELECT 1", { maxRows: 5 });
      const rows = batches[Symbol.asyncIterator]();
      expect((await rows.next()).value, what).toHaveLength(4);
      await expect(rows.next(), what).rejects.toBeInstanceOf(NoviError);
    }
  });

  it("are held a partition at a time, counted in the run's room until they are handed on", async () => {
    const service = await standIn({ script: () => NUMBERS(9000, { partitionRows: 4500 }) });
    const connection = await connect(service);
    const room = new RecordingRoom(READ_SLACK);
    const handle = await run(connection, "SELECT 1", { room });
    expect(handle.readAhead().rows).toBe(4500);
    expect(room.taken).toBe(handle.readAhead().bytes);
    const rows = handle.batches[Symbol.asyncIterator]();
    const left: number[] = [];
    for (let next = await rows.next(); !next.done && left.length < 4; next = await rows.next()) {
      expect(room.taken).toBe(handle.readAhead().bytes);
      left.push(handle.readAhead().rows);
    }
    expect(left).toEqual([2500, 500, 0, 2500]);
    await rows.return?.();
    expect(room.taken).toBe(0);
    expect(room.overdrawn).toBe(0);
    // A download has no room that bounds it: a partition past any Snowflake is asked for (128 MB) is refused.
    const wide = "x".repeat(1_000_000);
    const endless = await standIn({
      script: () => ({
        columns: [{ name: "T", type: "TEXT" }],
        rows: { count: 140, row: () => [wide] },
      }),
    });
    expect((await failure(run(await connect(endless), "SELECT 1"))).message).toMatch(
      /at once than Novi holds/,
    );
  });

  it("are no result where some are missing", async () => {
    const short = (text: string, arrived: Arrived) =>
      arrived.query.get("partition") === "1" ? text.replace(',["19"]', "") : text;
    const service = await standIn({
      script: () => NUMBERS(20, { partitionRows: 10 }),
      rewrite: short,
    });
    const error = await runFailure(await connect(service));
    expect(error).toMatchObject({
      code: "query-failed",
      message: expect.stringMatching(/before its end/),
    });
  });

  it("are asked for again where they came before what describes them", async () => {
    const turned = (text: string, arrived: Arrived) => {
      if (arrived.query.has("partition") || !text.startsWith("{")) return text;
      const { data, ...rest } = JSON.parse(text);
      return JSON.stringify({ data, ...rest });
    };
    const service = await standIn({ script: () => NUMBERS(3), rewrite: turned });
    expect(await rowsOf(await run(await connect(service), "SELECT 1"))).toEqual([[0], [1], [2]]);
  });

  it("end as cut where Snowflake says the result is too large for it to send", async () => {
    const service = await standIn({
      script: () => NUMBERS(3),
      rewrite: (text) => text.replace('"090001"', '"391908"'),
    });
    const result = await collect(await run(await connect(service), "SELECT 1"), LIMITS);
    expect([result.rowCount, result.truncated]).toEqual([3, true]);
  });

  it("keep two columns of one name apart", async () => {
    const service = await standIn({
      script: () => ({
        columns: [
          { name: "ID", type: "TEXT" },
          { name: "ID", type: "TEXT" },
        ],
        rows: [["one", "other"]],
      }),
    });
    const handle = await run(await connect(service), "SELECT 1");
    expect(handle.columns.map((column) => column.name)).toEqual(["ID", "ID"]);
    expect(await rowsOf(handle)).toEqual([["one", "other"]]);
  });

  it("holding a value of another form than its type's are refused, the value unsaid", async () => {
    const service = await standIn({
      script: () => ({ columns: [{ name: "D", type: "DATE" }], rows: [["a person's birthday"]] }),
    });
    const error = await runFailure(await connect(service));
    expect(error).toMatchObject({ code: "query-failed", message: expect.stringMatching(/DATE/) });
    expect(JSON.stringify(error.toBody())).not.toContain("birthday");
  });
});

describe("stopping a statement at Snowflake", () => {
  /** Runs what never ends, aborts it, and says how the stop ended. */
  const stopped = async (
    connection: Connection,
    when: () => Promise<void>,
    options: Partial<RunOptions> = {},
  ) => {
    const controller = new AbortController();
    const sent: Promise<StopOutcome>[] = [];
    const work = run(connection, "SELECT 1", {
      signal: controller.signal,
      lingering: (each) => sent.push(each),
      ...options,
    });
    work.catch(() => undefined);
    await when();
    const at = Date.now();
    controller.abort();
    const error = await failure(work);
    return { error, answeredIn: Date.now() - at, sent };
  };
  const ENDLESS = NUMBERS(1, { runsFor: Number.POSITIVE_INFINITY });

  it("is done by its handle, and confirmed", async () => {
    const service = await standIn({ script: () => ENDLESS });
    const connection = await connect(service);
    const { error, sent } = await stopped(connection, () =>
      until(() => service.requests.some((each) => each.method === "GET")),
    );
    expect(error.code).toBe("query-cancelled");
    expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    expect(service.statements[0]?.state).toBe("cancelled");
    expect(service.requests.filter(isCancel)).toHaveLength(1);
  });

  it("waits for the handle where the statement was still being submitted", async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const service = await standIn({
      script: () => ENDLESS,
      fault: async (arrived) => {
        if (isSubmission(arrived)) await held;
        return undefined;
      },
    });
    const connection = await connect(service);
    const { error, answeredIn, sent } = await stopped(connection, () =>
      until(() => service.requests.length === 1),
    );
    // The person is answered at once; the statement is accounted for until it is stopped.
    expect(error.code).toBe("query-cancelled");
    expect(answeredIn).toBeLessThan(500);
    expect(service.requests.some(isCancel)).toBe(false);
    answer();
    expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    expect(service.statements[0]?.state).toBe("cancelled");
  });

  it("is confirmed where the statement had ended by itself", async () => {
    const service: StandIn = await standIn({
      script: () => NUMBERS(1, { runsFor: 60_000 }),
      fault: (arrived) => {
        const [held] = service.statements;
        // It ends just before the stop arrives, which is then refused.
        if (isCancel(arrived) && held !== undefined) held.state = "done";
        return undefined;
      },
    });
    const { sent } = await stopped(await connect(service), () =>
      until(() => service.statements.length === 1),
    );
    expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    // It was asked how the statement stands, since a refusal does not say.
    expect(service.requests.at(-1)?.method).toBe("GET");
  });

  it("does not send a statement again that was refused", async () => {
    const service = await standIn({
      script: () => ENDLESS,
      fault: (arrived) =>
        isSubmission(arrived)
          ? { status: 429, body: { code: "390505", message: "Too many requests." } }
          : undefined,
    });
    const { error, sent } = await stopped(await connect(service), () =>
      until(() => service.requests.length === 1),
    );
    expect(error.code).toBe("query-cancelled");
    // Snowflake's own refusal: nothing of it ran, so there is nothing to stop.
    expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    expect(service.requests).toHaveLength(1);
  });

  it("sends nothing again once it was stopped, and waits out what may have been taken", async () => {
    const cases: Record<string, Fault> = {
      "an answer that was lost": "reset",
      "a gateway that waited too long": {
        status: 504,
        body: { code: "390504", message: "Not processed." },
      },
      "a refusal that says nothing": { status: 429, body: {} },
      "a page that is not the API's": { status: 503, body: "<html>Busy</html>" },
    };
    await Promise.all(
      Object.entries(cases).map(async ([what, answer]) => {
        let asked = 0;
        const service = await standIn({
          script: () => ENDLESS,
          fault: (arrived) => (isSubmission(arrived) && asked++ === 0 ? answer : undefined),
        });
        const { error, sent } = await stopped(
          await ready(service),
          () => until(() => service.requests.length === 1),
          { timeoutMs: 500 },
        );
        expect(error.code, what).toBe("query-cancelled");
        expect(await Promise.all(sent), what).toMatchObject([{ confirmed: false }]);
        // Sent again, it would have started what was stopped.
        expect(service.requests, what).toHaveLength(1);
        expect(service.statements, what).toHaveLength(0);
      }),
    );
  });

  it("is confirmed only by Snowflake's own word for the statement, and waited out otherwise", async () => {
    const page = { status: 200, body: "<html>Signed in</html>" };
    const other = "01b71944-0001-b181-0000-0129032279f6";
    const about = (code: string, message: string, statementHandle: string) => ({
      code,
      message,
      sqlState: "57014",
      statementHandle,
    });
    const own = (arrived: Arrived) => arrived.path.split("/")[4] ?? "";
    const cases: Record<string, (arrived: Arrived) => Fault> = {
      "a page that is not the API's": () => page,
      "a statement not found": (arrived) => ({
        status: 422,
        body: about("000709", `Statement ${own(arrived)} not found`, own(arrived)),
      }),
      "another statement's end": (arrived) => ({
        status: isCancel(arrived) ? 200 : 422,
        body: about("000604", "SQL execution canceled", other),
      }),
      "a refusal that says it still runs": (arrived) => ({
        status: 422,
        body: about("333334", "Asynchronous execution in progress.", own(arrived)),
      }),
      "a refusal cut short": (arrived) => ({
        status: 422,
        body: JSON.stringify(about("000604", "SQL execution canceled", own(arrived))).slice(0, -1),
      }),
      "words without a code": (arrived) => ({
        status: isCancel(arrived) ? 200 : 422,
        body: { message: "successfully canceled", statementHandle: own(arrived) },
      }),
    };
    await Promise.all(
      Object.entries(cases).map(async ([what, answer]) => {
        let asked = false;
        const service = await standIn({
          script: () => ENDLESS,
          fault: (arrived) => {
            asked ||= isCancel(arrived);
            return asked ? answer(arrived) : undefined;
          },
        });
        const connection = await ready(service);
        const from = Date.now();
        const { sent } = await stopped(
          connection,
          () => until(() => service.statements.length === 1),
          { timeoutMs: 500 },
        );
        expect(await Promise.all(sent), what).toEqual([
          {
            confirmed: false,
            // Novi's own words, whatever Snowflake's were.
            reason:
              "Snowflake did not confirm that it stopped this statement. Novi held the run's place until the statement's own time limit had passed.",
          },
        ]);
        // The run's limit and its margin, in the whole seconds it was sent as.
        const [held] = service.statements;
        expect(held?.submitted.timeout).toBe(1);
        expect(Date.now() - from, what).toBeGreaterThanOrEqual(950);
      }),
    );
  });

  it("is confirmed for one that had yet to start only once it was stopped", async () => {
    const service = await standIn({
      script: () => NUMBERS(1, { runsFor: Number.POSITIVE_INFINITY, startsAfter: 500 }),
    });
    const connection = await ready(service);
    const { sent } = await stopped(connection, () => until(() => service.statements.length === 1));
    // The cancel came first: Snowflake did not find the statement, which starts all the same.
    await until(() => service.requests.some(isCancel));
    expect(service.statements[0]?.state).toBe("accepted");
    let outcome: StopOutcome | null = null;
    void sent[0]?.then((said) => {
      outcome = said;
    });
    await until(() => service.statements[0]?.state !== "accepted");
    expect(outcome).toBeNull();
    // It is asked for again, so what starts late does not run on until its time limit.
    await until(() => outcome !== null);
    expect(outcome).toEqual({ confirmed: true });
    expect(service.statements[0]?.state).toBe("cancelled");
  });

  it("is not confirmed for one that never started in its time", async () => {
    const service = await standIn({ script: () => NUMBERS(1, { startsAfter: 60_000 }) });
    const connection = await ready(service);
    const from = Date.now();
    const { sent } = await stopped(connection, () => until(() => service.statements.length === 1), {
      timeoutMs: 500,
    });
    expect(await Promise.all(sent)).toEqual([
      { confirmed: false, reason: expect.stringMatching(/did not confirm/) },
    ]);
    expect(Date.now() - from).toBeGreaterThanOrEqual(950);
  });

  it("is not confirmed by an answer that turns out to be another statement's", async () => {
    const service = await standIn({
      script: () => NUMBERS(5000),
      // The answer that holds the rows alone, which says whose they are after them.
      rewrite: (text) =>
        text.includes('"code":"090001"')
          ? text.replace(
              /"statementHandle":"[^"]*"/,
              '"statementHandle":"01b71944-0001-b181-0000-0129032279f6"',
            )
          : text,
    });
    const connection = await ready(service);
    const sent: Promise<StopOutcome>[] = [];
    const from = Date.now();
    const error = await runFailure(connection, "SELECT 1", {
      timeoutMs: 900,
      lingering: (each) => sent.push(each),
    });
    expect(error.code).toBe("query-failed");
    expect(await Promise.all(sent)).toMatchObject([{ confirmed: false }]);
    expect(Date.now() - from).toBeGreaterThanOrEqual(950);
  });

  it("is confirmed by a refusal only where it is whole, Snowflake's own, and of a statement never taken", async () => {
    const own = { status: 403, body: { code: "390999", message: "Not allowed." } };
    // Something in between refused the rest, and may have passed the statement on.
    const cases: [string, Fault[], boolean][] = [
      ["Snowflake's own", [own], true],
      ["a page", [{ status: 403, body: "<html>Blocked</html>" }], false],
      ["a bare number", [{ status: 403, body: { code: "403", message: "Blocked." } }], false],
      ["no message", [{ status: 403, body: { code: "390999" } }], false],
      ["cut short", [{ status: 403, body: '{"code":"390999","message":"Not all' }], false],
      ["after one that was lost", ["reset", own], false],
    ];
    await Promise.all(
      cases.map(async ([what, answers, confirmed]) => {
        let asked = 0;
        const service = await standIn({
          script: () => ENDLESS,
          fault: (arrived) => (isSubmission(arrived) ? answers[asked++] : undefined),
        });
        const sent: Promise<StopOutcome>[] = [];
        const error = await runFailure(await ready(service), "SELECT 1", {
          timeoutMs: 900,
          lingering: (each) => sent.push(each),
        });
        expect(error.code, what).toBe("datasource-unavailable");
        expect(await Promise.all(sent), what).toMatchObject([{ confirmed }]);
        expect(service.requests, what).toHaveLength(answers.length);
      }),
    );
  });

  it("is not confirmed where Snowflake does not answer, and is waited out", async () => {
    const service = await standIn({
      script: () => ENDLESS,
      fault: (arrived) =>
        isCancel(arrived) ? { status: 403, body: { message: "Not now." } } : undefined,
    });
    const connection = await ready(service);
    const from = Date.now();
    const { sent } = await stopped(connection, () => until(() => service.statements.length === 1), {
      timeoutMs: 300,
    });
    const [outcome] = await Promise.all(sent);
    expect(outcome).toMatchObject({ confirmed: false, reason: expect.stringMatching(/confirm/) });
    // Held until the statement's own time limit, a whole second, had passed.
    expect(Date.now() - from).toBeGreaterThanOrEqual(950);
  });

  it("happens at the run's time limit", async () => {
    const service = await standIn({ script: () => ENDLESS });
    const sent: Promise<StopOutcome>[] = [];
    const error = await runFailure(await ready(service), "SELECT 1", {
      timeoutMs: 1000,
      lingering: (each) => sent.push(each),
    });
    expect(error.code).toBe("query-timeout");
    expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    expect(service.statements[0]?.state).toBe("cancelled");
  });

  it("happens when the data source is closed", async () => {
    const service = await standIn({ script: () => ENDLESS });
    const connection = await connect(service);
    const work = failure(run(connection, "SELECT 1"));
    await until(() => service.statements.length === 1);
    await connection.close();
    expect(service.statements[0]?.state).toBe("cancelled");
    expect(await work).toMatchObject({
      code: "datasource-unavailable",
      message: "This connection to Snowflake was closed.",
    });
    expect((await failure(connection.test())).code).toBe("datasource-unavailable");
    await until(() => service.connections() === 0);
  });

  it("goes past a source whose every connection is taken", async () => {
    const service = await standIn({ script: () => ENDLESS });
    const connection = await connect(service, { maxConnections: 1 });
    const { sent } = await stopped(connection, () => until(() => service.requests.length > 1));
    expect(await Promise.all(sent)).toEqual([{ confirmed: true }]);
    const stop = service.requests.find(isCancel);
    const others = service.requests.filter((each) => !isCancel(each));
    expect(others.map((each) => each.connection)).not.toContain(stop?.connection);
  });
});

describe("what Snowflake refuses", () => {
  const refusal = async (code: string, sqlState: string, message: string, text?: string) => {
    const service = await standIn({ script: () => ({ refusal: { code, sqlState, message } }) });
    return runFailure(await connect(service), text);
  };

  it.each([
    [
      "002003",
      "42S02",
      "SQL compilation error:\nObject 'ORDERS' does not exist or not authorized.",
      "query-failed",
      /does not exist, or the role NOVI_READER may not use it/,
    ],
    [
      "003001",
      "42501",
      "SQL access control error:\nInsufficient privileges to operate on table 'ORDERS'",
      "query-failed",
      /The role NOVI_READER may not do this/,
    ],
    [
      "000606",
      "57P03",
      "No active warehouse selected in the current session.  Select an active warehouse with the 'use warehouse' command.",
      "datasource-unavailable",
      /could not use the warehouse NOVI_WH/,
    ],
    [
      "090073",
      "22000",
      "Warehouse 'NOVI_WH' cannot be resumed because resource monitor 'LIMIT1' has exceeded its quota.",
      "datasource-unavailable",
      /used the credits its resource monitor allows/,
    ],
    [
      "000999",
      "57P03",
      "Warehouse 'NOVI_WH' is suspended. Use ALTER WAREHOUSE to resume it.",
      "datasource-unavailable",
      /warehouse NOVI_WH is suspended and did not start.*AUTO_RESUME/,
    ],
    // Words a statement brought with it say nothing of a warehouse.
    [
      "000904",
      "42000",
      "SQL compilation error: error line 1 at position 7\ninvalid identifier 'WAREHOUSE_SUSPENDED'",
      "query-failed",
      /could not run this query/,
    ],
    ["000604", "57014", "SQL execution canceled", "query-cancelled", /cancelled in Snowflake/],
    [
      "000630",
      "57014",
      "Statement reached its statement or warehouse timeout of 30 second(s) and was canceled.",
      "query-timeout",
      /took longer than allowed/,
    ],
    [
      "100039",
      "22003",
      "Numeric value '100000000000000000000000000000000000000' is out of range",
      "query-failed",
      /past the largest the database holds/,
    ],
    ["100051", "22012", "Division by zero", "query-failed", /could not run this query/],
  ])("%s is said in words of Novi's own", async (code, sqlState, message, as, words) => {
    const error = await refusal(code, sqlState, message);
    expect(error).toMatchObject({ code: as, message: expect.stringMatching(words) });
    if (as === "query-failed") {
      expect(error.details).toMatchObject({ databaseMessage: message, databaseCode: code });
    }
  });

  it("is told of the statement that was asked about, and of no other", async () => {
    const about = (statementHandle: string | undefined) => ({
      status: 422,
      body: {
        code: "000904",
        sqlState: "42000",
        message: "invalid identifier 'SOMEONE_ELSES'",
        statementHandle,
      },
    });
    const other = "01b71944-0001-b181-0000-0129032279f6";
    // As it is asked after, and as a later partition of it is asked for.
    for (const partition of [null, "1"]) {
      for (const own of [true, false]) {
        const service: StandIn = await standIn({
          script: () => NUMBERS(4, { partitionRows: 2 }),
          fault: (arrived) =>
            arrived.method === "GET" && arrived.query.get("partition") === partition
              ? about(own ? service.statements[0]?.handle : other)
              : undefined,
        });
        const error = await runFailure(await connect(service));
        expect(error.code).toBe("query-failed");
        expect(JSON.stringify(error.toBody()).includes("SOMEONE_ELSES")).toBe(own);
      }
    }
  });

  it("shows a code only where it is one", async () => {
    const error = await refusal("say anything", "at all", "Something failed.");
    expect(error.details).toEqual({ databaseMessage: "Something failed." });
    expect((await refusal("012345", "42000", "Something failed.")).details).toMatchObject({
      databaseCode: "012345",
    });
  });

  it("is told by its words where its code is one Novi does not know", async () => {
    const error = await refusal("999999", "42S02", "Schema 'X' does not exist or not authorized.");
    expect(error.message).toMatch(/does not exist, or the role/);
  });

  it("names the place in the statement, counted in characters", async () => {
    const text = "SELECT\n  '🎉', nope\nFROM t";
    const error = await refusal(
      "000904",
      "42000",
      "SQL compilation error: error line 2 at position 7\ninvalid identifier 'NOPE'",
      text,
    );
    const at = Number(error.details?.databasePosition);
    expect(error.details?.databasePositionUnit).toBe("character");
    expect([...text].slice(at - 1, at + 3).join("")).toBe("nope");
  });

  it.each([
    ["the time of the token", { now: () => Date.now() + 120_000 }, /clock/],
    ["the user", { user: "someone_else" }, /no user named novi/],
    ["the account", { account: "other-account" }, /account identifier is not/],
    ["the key", { publicKeys: [] as KeyObject[] }, /does not match a public key novi has/],
  ])("of the sign-in is said: %s", async (_what, options, message) => {
    const service = await standIn({ ...SEEN, ...options });
    const error = await failure((await connect(service)).test());
    expect(error).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(message),
    });
    // The stand-in repeats the token in its refusal, as the documentation's example does.
    const token = /Bearer (\S+)/.exec(service.requests[0]?.headers.authorization ?? "")?.[1] ?? "";
    expect(token.length).toBeGreaterThan(100);
    const shown = JSON.stringify(error.toBody());
    expect(shown).not.toContain(token);
    expect(shown).not.toContain(token.split(".")[2]);
  });

  it("is told apart from what a proxy answers", async () => {
    const page = "<html>Sign in to the network</html>";
    const service = await standIn({ fault: () => ({ status: 200, body: page }) });
    expect((await runFailure(await connect(service))).message).toMatch(/cannot read/);
    const refusing = await standIn({ fault: () => ({ status: 407, body: page }) });
    const error = await runFailure(await connect(refusing));
    expect(error).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/HTTP 407.*proxy/),
    });
  });

  it("is never followed to another place", async () => {
    const other = await standIn();
    const service = await standIn({
      fault: () => ({ status: 307, headers: { Location: `${other.origin}/api/v2/statements` } }),
    });
    const error = await runFailure(await connect(service));
    expect(error.message).toMatch(/HTTP 307/);
    expect(other.requests).toHaveLength(0);
  });

  it("holds a huge error to what Novi keeps of one", async () => {
    const message = `SQL compilation error: ${"y".repeat(5_000_000)}`;
    const error = await refusal("001003", "42000", message);
    expect(error.details?.databaseCode).toBe("001003");
    expect(JSON.stringify(error.toBody()).length).toBeLessThan(20_000);
  });
});

describe("a token that comes back", () => {
  const tokenOf = (arrived: Arrived) =>
    arrived.headers.authorization?.slice("Bearer ".length) ?? "";

  /** `value` with its text at `at`, counted from 0, replaced; how many texts it holds is counted in `seen`. */
  const replaced = (value: unknown, at: number, by: string, seen: { texts: number }): unknown => {
    if (typeof value === "string") return seen.texts++ === at ? by : value;
    if (Array.isArray(value)) return value.map((each) => replaced(each, at, by, seen));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, each]) => [key, replaced(each, at, by, seen)]),
    );
  };
  /** Everything a person, a log, or a row could be given of `value`. */
  const shown = (value: unknown): string =>
    value instanceof NoviError
      ? JSON.stringify([value.toBody(), value.message, value.stack, String(value.cause)])
      : JSON.stringify(value);
  const outcome = async (work: () => Promise<unknown>): Promise<string> => {
    try {
      return shown(await work());
    } catch (error) {
      expect(error).toBeInstanceOf(NoviError);
      return shown(error);
    }
  };
  const TABLE: FixtureTable = {
    schema: "PUBLIC",
    name: "T",
    comment: "What it is",
    columns: [{ name: "ID", type: "NUMBER", precision: 38, scale: 0, comment: "Which" }],
    primaryKey: ["ID"],
  };
  const CATALOG: FixtureCatalog = { database: "SHOP", schemas: ["PUBLIC"], tables: [TABLE] };
  const script = (submitted: Submitted): Scripted | undefined => {
    const { statement } = submitted;
    if (statement === "SELECT 1") {
      return {
        columns: ["A", "B"].map((name) => ({ name, type: "TEXT", length: 16 })),
        rows: [["a", "b"]],
      };
    }
    if (statement === "SELECT 2") return NUMBERS(1, { runsFor: Number.POSITIVE_INFINITY });
    if (statement === "SELECT 3") {
      return { refusal: { code: "000904", sqlState: "42000", message: "invalid identifier" } };
    }
    if (statement.startsWith("SHOW TERSE")) {
      return { columns: [{ name: "name", type: "TEXT" }], rows: [["SALES"]] };
    }
    return catalogAnswer(CATALOG, submitted);
  };
  /** All that Novi gives of an account, each kind of work once. */
  const everything = async (service: StandIn, tested: StandIn): Promise<string[]> => {
    const connection = await ready(service);
    const read = async (text: string) => {
      const handle = await run(connection, text);
      const { columns, engineId } = handle;
      // Rows are data, whatever is in them; all that is said of them is not.
      const rows = (await rowsOf(handle)).map((row) =>
        row.map((cell) => (String(cell).length > 100 ? "a cell" : cell)),
      );
      return { columns, engineId, rows };
    };
    const stops: Promise<StopOutcome>[] = [];
    return Promise.all([
      outcome(async () => (await connect(tested)).test()),
      outcome(() => read("SELECT 1")),
      outcome(() => read("SELECT 3")),
      outcome(async () => {
        const work = run(connection, "SELECT 2", {
          timeoutMs: 700,
          lingering: (each) => stops.push(each),
        });
        const error = await failure(work);
        return [shown(error), await Promise.all(stops)];
      }),
      outcome(async () => {
        const tables: IntrospectedTable[] = [];
        for await (const page of connection.introspect()) tables.push(...page);
        return tables;
      }),
      outcome(async () =>
        snowflakeDriver({ origin: service.origin }).listChoices?.(SETTINGS, context(), {
          list: "schemas",
          search: "",
          limit: 10,
          signal: new AbortController().signal,
          heldSecret: () => undefined,
        }),
      ),
    ]);
  };

  it("in any field of any answer but a row's reaches no error, no name, and no reason", async () => {
    let most = 0;
    const holding = async (at: number, escaped = false) => {
      const rewrite = (text: string, arrived: Arrived) => {
        const seen = { texts: 0 };
        const written = replaced(JSON.parse(text), at, tokenOf(arrived), seen);
        most = Math.max(most, seen.texts);
        const given = JSON.stringify(written);
        // Written with an escape, as JSON allows, it is not in the answer's bytes.
        return escaped
          ? given.replaceAll(tokenOf(arrived), `\\u0065${tokenOf(arrived).slice(1)}`)
          : given;
      };
      // The session apart: a run whose session is refused would show nothing of the rest.
      const service = await standIn({ script, rewrite });
      const said = await everything(service, await standIn({ ...SEEN, rewrite }));
      const token = tokenOf(service.requests[0] as Arrived);
      expect(token.length).toBeGreaterThan(400);
      expect(token.startsWith("e")).toBe(true);
      for (const each of said) expect(each, `text ${at}`).not.toContain(token.slice(0, 200));
      return said;
    };
    // None is replaced: everything is given, so the other rounds have something to hide it in.
    const plain = await holding(Number.POSITIVE_INFINITY);
    expect(plain[0]).toContain("Snowflake 9.40.1");
    expect(plain[1]).toContain('"rows":[["a","b"]]');
    expect(plain[2]).toContain("invalid identifier");
    expect(plain[4]).toContain("What it is");
    expect(plain[5]).toContain("SALES");
    expect(most).toBeGreaterThan(10);
    for (const escaped of [false, true]) {
      await Promise.all(Array.from({ length: most }, (_, at) => holding(at, escaped)));
    }
  });

  it("in a refusal that took longer than the token was good for is not shown", async () => {
    let now = Date.now();
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let first: string | undefined;
    const service = await standIn({
      now: () => now,
      script: () => NUMBERS(1),
      fault: async (arrived) => {
        if (first !== undefined) return undefined;
        first = tokenOf(arrived);
        await waiting;
        return {
          status: 401,
          body: { code: first, message: `Refused: ${first}.`, sqlState: first },
        };
      },
    });
    const connection = await connect(service, {}, context(), { now: () => now });
    const refused = runFailure(connection);
    await until(() => first !== undefined);
    for (let count = 0; count < 12; count++) {
      now += 31_000;
      await rowsOf(await run(connection, "SELECT 1"));
    }
    answer();
    const error = await refused;
    expect(error.details).toEqual({ databaseMessage: "Refused: [hidden]" });
    expect(shown(error)).not.toContain(first?.slice(0, 200));
  });

  it("is no version, which is digits and points or is not shown", async () => {
    for (const [given, version] of [
      ["10.15.100", "Snowflake 10.15.100"],
      ["10.15.100 for someone", "Snowflake"],
      ["", "Snowflake"],
    ] as const) {
      const rewrite = (text: string) => text.replace("9.40.1", given);
      const service = await standIn({ ...SEEN, rewrite });
      expect(await (await connect(service)).test()).toEqual({ version });
    }
  });
});

describe("reaching Snowflake", () => {
  it("goes to the account's own host, and to a private one when told", async () => {
    const asked = new Set<string>();
    const given = context({
      lookup: async (host) => {
        asked.add(host);
        return [{ address: "169.254.169.254", family: 4 }];
      },
    });
    const at = async (settings: FormValue) => {
      const connection = await snowflakeDriver().connect({ ...SETTINGS, ...settings }, given);
      open.push(connection);
      // The address is one Novi never reaches: nothing is sent.
      return failure(connection.test());
    };
    expect((await at({})).code).toBe("forbidden");
    await at({ account: "XY12345.us-east-2.aws" });
    await at({ host: "myorg-myaccount.privatelink.snowflakecomputing.com" });
    expect(asked).toEqual(
      new Set([
        // The name in the address has no underscore, which a certificate could not cover.
        "myorg-my-account.snowflakecomputing.com",
        "xy12345.us-east-2.aws.snowflakecomputing.com",
        "myorg-myaccount.privatelink.snowflakecomputing.com",
      ]),
    );
  });

  it("asks for a host again once it could not be found", async () => {
    const service = await standIn({ script: () => NUMBERS(1) });
    let found = false;
    const given = context({
      lookup: async () => {
        if (!found) throw Object.assign(new Error("no"), { code: "ENOTFOUND" });
        return [{ address: "127.0.0.1", family: 4 }];
      },
    });
    const connection = await connect(service, {}, given, {
      origin: `http://localhost:${service.port}`,
    });
    await failure(connection.test());
    found = true;
    expect((await connection.test()).version).toBe("Snowflake 9.40.1");
  });

  it("takes an account identifier, and nothing that is part of an address", async () => {
    for (const account of [
      "https://myorg-myaccount.snowflakecomputing.com",
      "myorg-myaccount.snowflakecomputing.com",
      "evil.example/",
      "a@b",
      "a b",
      "a:1",
    ]) {
      const error = await failure(snowflakeDriver().connect({ ...SETTINGS, account }, context()));
      expect({ account, code: error.code }).toEqual({ account, code: "invalid-request" });
      expect(error.message).toMatch(/myorg-myaccount/);
    }
    const error = await failure(
      snowflakeDriver().connect({ ...SETTINGS, host: "https://x.example/" }, context()),
    );
    expect(error.message).toMatch(/host alone/);
  });

  it("sends a token to Snowflake's own hosts only", async () => {
    const to = (host: string) => snowflakeDriver().connect({ ...SETTINGS, host }, context());
    for (const host of [
      "snowflake.example",
      "snowflakecomputing.com.example",
      "evilsnowflakecomputing.com",
      "myorg-myaccount.snowflakecomputing.com.",
      "snowflakecomputing.com",
      "10.0.0.7",
    ]) {
      const error = await failure(to(host));
      expect({ host, code: error.code }).toEqual({ host, code: "invalid-request" });
    }
    expect((await failure(to("snowflake.example"))).message).toMatch(
      /ends in \.snowflakecomputing\.com, or \.snowflakecomputing\.cn/,
    );
    for (const host of [
      "myorg-myaccount.privatelink.snowflakecomputing.com",
      "xy12345.us-west-2.privatelink.snowflakecomputing.com",
      "xy12345.cn-northwest-1.aws.snowflakecomputing.cn",
      "MyOrg-MyAccount.SnowflakeComputing.com",
    ]) {
      // Reads the settings alone: nothing is sent before a connection is used.
      open.push(await to(host));
    }
  });

  it("goes unencrypted only to a stand-in on this machine", async () => {
    await expect(
      snowflakeDriver({ origin: "http://example.com" }).connect(SETTINGS, context()),
    ).rejects.toThrow(/only on this machine/);
  });

  /** A certificate for `name` that signs itself, or null where `openssl` is not here. */
  const certificate = (name: string): { cert: string; key: string } | null => {
    const dir = mkdtempSync(join(tmpdir(), "novi-snowflake-"));
    const at = (file: string) => join(dir, file);
    try {
      execFileSync(
        "openssl",
        [
          ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
          ...["-keyout", at("key.pem"), "-out", at("cert.pem")],
          ...["-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`],
        ],
        { stdio: "ignore" },
      );
      return {
        cert: readFileSync(at("cert.pem"), "utf8"),
        key: readFileSync(at("key.pem"), "utf8"),
      };
    } catch {
      return null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("checks the certificate, against an authority of the person's own when given", async (test) => {
    const tls = certificate("localhost");
    const elsewhere = certificate("elsewhere.example");
    if (tls === null || elsewhere === null) {
      test.skip("No openssl to make a certificate with");
      return;
    }
    const service = await standIn({ tls });
    const given = context({ lookup: localhostLookup });
    const trusted = await connect(service, { caCertificate: tls.cert }, given);
    expect((await trusted.test()).version).toBe("Snowflake 9.40.1");
    const untrusted = await failure((await connect(service, {}, given)).test());
    expect(untrusted).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/not signed by an authority Novi trusts.*CA certificate/),
    });
    const other = await standIn({ ...SEEN, tls: elsewhere });
    const wrong = await failure(
      (await connect(other, { caCertificate: elsewhere.cert }, given)).test(),
    );
    expect(wrong.message).toMatch(/is for another host/);
    // No request was sent where the certificate was refused.
    expect(other.requests).toHaveLength(0);
  });
});

/** The first page of a listing. */
const firstPage = (connection: Connection) =>
  connection.introspect()[Symbol.asyncIterator]().next();

describe("the session of a connection to Snowflake", () => {
  it("names the warehouse, the database, or the role that cannot be used", async () => {
    const service = await standIn({
      warehouses: ["NOVI_WH"],
      databases: ["SHOP"],
      roles: ["NOVI_READER"],
    });
    expect(await (await connect(service)).test()).toEqual({ version: "Snowflake 9.40.1" });
    const cases: [FormValue, RegExp][] = [
      [{ warehouse: "novi_wh" }, /no warehouse named novi_wh.*in capitals/],
      [{ database: "shop" }, /no database named shop.*in capitals/],
      [{ role: "NOBODY" }, /Check that the role/],
    ];
    for (const [settings, message] of cases) {
      const error = await failure((await connect(service, settings)).test());
      expect(error).toMatchObject({
        code: "datasource-unavailable",
        message: expect.stringMatching(message),
      });
    }
  });

  it("refuses a user whose quoted names are read as if they had no quotes", async () => {
    const service = await standIn({
      ...SEEN,
      rewrite: (text) =>
        text.replace(/"name":"([a-z]+)"/g, (_, name) => `"name":"${name.toUpperCase()}"`),
    });
    const connection = await connect(service);
    for (const work of [connection.test(), run(connection, "SELECT 1"), firstPage(connection)]) {
      expect((await failure(work)).message).toMatch(/QUOTED_IDENTIFIERS_IGNORE_CASE/);
    }
  });

  it("holds every session to the role, the warehouse, and the database it names", async () => {
    const cases: [StandInOptions["session"], FormValue, RegExp][] = [
      [{ role: "PUBLIC" }, {}, /no role named NOVI_READER, or this user may not use it/],
      [{ warehouse: "OTHER_WH" }, {}, /no warehouse named NOVI_WH, or the role NOVI_READER/],
      [{ warehouse: null }, { role: "" }, /no warehouse named NOVI_WH, or this user/],
      [{ database: "OTHER" }, {}, /no database named SHOP/],
      [{ database: null }, {}, /no database named SHOP/],
    ];
    for (const [session, settings, message] of cases) {
      const service = await standIn({ ...SEEN, script: () => NUMBERS(1), session });
      const connection = await connect(service, settings);
      // Not the test alone: nothing runs, and nothing is listed, in another session.
      const works = [
        () => connection.test(),
        () => run(connection, "SELECT 1"),
        () => firstPage(connection),
      ];
      for (const work of works) {
        const error = await failure(work());
        expect(error).toMatchObject({
          code: "datasource-unavailable",
          message: expect.stringMatching(message),
        });
      }
      const asked = service.statements.map((each) => each.submitted.statement);
      expect(asked.every((text) => text.includes("CURRENT_ROLE()"))).toBe(true);
    }
    // A role the settings do not name is the user's own, whichever it is.
    const service = await standIn({ session: { role: "ANYONE" }, script: () => NUMBERS(1) });
    const connection = await connect(service, { role: "" });
    expect(await rowsOf(await run(connection, "SELECT 1"))).toEqual([[0]]);
  });

  it("asks what the session is once for the runs that wait for it, and again after a refusal", async () => {
    let refuse = true;
    const service = await standIn({
      ...SEEN,
      script: () => NUMBERS(1),
      fault: (arrived) =>
        refuse && isSubmission(arrived) ? { status: 403, body: { code: "390999" } } : undefined,
    });
    const connection = await connect(service);
    expect((await failure(run(connection, "SELECT 1"))).code).toBe("datasource-unavailable");
    expect(service.statements).toHaveLength(0);
    refuse = false;
    const both = [run(connection, "SELECT 1"), run(connection, "SELECT 2")];
    for (const handle of await Promise.all(both)) await rowsOf(handle);
    await rowsOf(await run(connection, "SELECT 3"));
    const asked = service.statements.map((each) => each.submitted.statement);
    expect(asked.filter((text) => text.includes("CURRENT_ROLE()"))).toHaveLength(1);
    expect(asked[0]).toContain("CURRENT_ROLE()");
    expect(asked).toHaveLength(4);
  });

  it("refuses a setting the SQL API does not take", async () => {
    const service = await standIn(SEEN);
    const connection = await connect(
      service,
      {},
      context({ session: { settings: { timezone: "UTC", week_start: 1 } } }),
    );
    for (const work of [connection.test(), run(connection, "SELECT 1")]) {
      expect(await failure(work)).toMatchObject({
        code: "unsupported",
        message: expect.stringMatching(/week_start/),
      });
    }
    expect(service.requests).toHaveLength(0);
  });
});

describe("listing Snowflake's tables", () => {
  const table = (schema: string, name: string, more: Partial<FixtureTable> = {}): FixtureTable => ({
    schema,
    name,
    rows: 1,
    columns: [{ name: "ID", type: "NUMBER", precision: 38, scale: 0, nullable: false }],
    ...more,
  });
  const many = Array.from({ length: 250 }, (_, index) =>
    table("BIG", `T${String(index).padStart(4, "0")}`),
  );
  const CATALOG: FixtureCatalog = {
    database: "SHOP",
    schemas: ["BIG", "EMPTY", 'it\'s "odd"', "SALES"],
    tables: [
      ...many,
      table("SALES", "ORDERS", {
        clustering: "LINEAR(REGION, TO_DATE(AT))",
        columns: [
          { name: "ID", type: "NUMBER", precision: 38, scale: 0, nullable: false },
          { name: "REGION", type: "TEXT", characters: 16, comment: "Where" },
          { name: "TOTAL", type: "NUMBER", precision: 12, scale: 2 },
          { name: "AT", type: "TIMESTAMP_TZ", fraction: 9 },
          { name: "DOC", type: "VARIANT" },
        ],
        primaryKey: ["ID"],
        foreignKeys: [{ columns: ["ID"], schema: "BIG", table: "T0001", to: ["ID"] }],
      }),
      table("SALES", "LIVE", { hybrid: true, primaryKey: ["ID"] }),
      table("SALES", "SEEN", { type: "VIEW" }),
      table("SALES", "KEPT", { type: "MATERIALIZED VIEW" }),
      table("SALES", "OUTSIDE", { type: "EXTERNAL TABLE" }),
      table('it\'s "odd"', "x"),
    ],
  };
  const service = (more: Partial<StandInOptions> = {}, catalog = CATALOG) =>
    standIn({ script: (submitted) => catalogAnswer(catalog, submitted), ...more });
  const listed = async (
    connection: Connection,
    options: Parameters<Connection["introspect"]>[0] = {},
  ) => {
    const pages: IntrospectedTable[][] = [];
    for await (const page of connection.introspect(options)) pages.push(page);
    return pages;
  };
  const names = (pages: IntrospectedTable[][]) =>
    pages.flat().map((each) => `${each.schema}.${each.name}`);

  it("reads a page of a schema at a time, in order", async () => {
    const started = await service();
    const pages = await listed(await connect(started));
    expect(pages.map((page) => page.length)).toEqual([100, 100, 50, 5, 1]);
    const all = names(pages);
    expect(all.slice(0, 2)).toEqual(["BIG.T0000", "BIG.T0001"]);
    expect(all.slice(250)).toEqual([
      "SALES.KEPT",
      "SALES.LIVE",
      "SALES.ORDERS",
      "SALES.OUTSIDE",
      "SALES.SEEN",
      'it\'s "odd".x',
    ]);
    // Keys are asked for once a schema that holds tables, and never of one that holds none.
    const shown = started.statements
      .map((each) => each.submitted.statement)
      .filter((text) => text.startsWith("SHOW"));
    expect(shown).toEqual(
      ['"BIG"', '"SALES"', '"it\'s ""odd"""'].flatMap((schema) => [
        `SHOW PRIMARY KEYS IN SCHEMA ${schema}`,
        `SHOW IMPORTED KEYS IN SCHEMA ${schema}`,
      ]),
    );
    // Every name that is a value is bound.
    for (const { submitted } of started.statements) {
      if (submitted.statement.startsWith("SHOW")) continue;
      expect(submitted.statement).not.toMatch(/SALES|BIG|odd/);
    }
  });

  it("goes on after a table, and lists only the schemas asked for", async () => {
    const connection = await connect(await service());
    const after = await listed(connection, { after: { schema: "BIG", name: "T0247x" } });
    expect(names(after).slice(0, 3)).toEqual(["BIG.T0248", "BIG.T0249", "SALES.KEPT"]);
    // A table that is gone since still marks the place.
    const past = await listed(connection, { after: { schema: "SALES", name: "SEEN" } });
    expect(names(past)).toEqual(['it\'s "odd".x']);
    const chosen = await listed(connection, { schemas: ["SALES", "EMPTY", "NOWHERE"] });
    expect(names(chosen)).toHaveLength(5);
  });

  it("says what each table and column is", async () => {
    const pages = await listed(await connect(await service()), { schemas: ["SALES"] });
    const byName = new Map(pages.flat().map((each) => [each.name, each]));
    const orders = byName.get("ORDERS");
    expect(
      orders?.columns.map(({ name, databaseType, baseType }) => [name, databaseType, baseType]),
    ).toEqual([
      ["ID", "NUMBER(38,0)", "integer"],
      ["REGION", "VARCHAR(16)", "string"],
      ["TOTAL", "NUMBER(12,2)", "decimal"],
      ["AT", "TIMESTAMP_TZ(9)", "datetime"],
      ["DOC", "VARIANT", "json"],
    ]);
    expect(orders).toMatchObject({
      kind: "table",
      rowEstimate: 1,
      sortKey: ["REGION"],
      partitionKey: [],
      // Known only inside of an expression, which is not read.
      mainTime: null,
      foreignKeys: [
        {
          column: "ID",
          references: { schema: "BIG", table: "T0001", column: "ID" },
          enforced: false,
        },
      ],
    });
    // Declared, and not enforced: never trusted to match one row.
    expect(orders?.columns[0]).toMatchObject({ primaryKey: false, declaredPrimaryKey: true });
    expect(orders?.columns[1]).toMatchObject({ description: "Where", nullable: true });
    // A hybrid table's is enforced.
    expect(byName.get("LIVE")?.columns[0]).toMatchObject({
      primaryKey: true,
      declaredPrimaryKey: false,
    });
    expect(["SEEN", "KEPT", "OUTSIDE"].map((name) => byName.get(name)?.kind)).toEqual([
      "view",
      "materialized-view",
      "external",
    ]);
  });

  it("names the first time a table is clustered by", async () => {
    const columns = [
      { name: "REGION", type: "TEXT", characters: 16 },
      { name: "AT", type: "TIMESTAMP_NTZ", fraction: 9 },
      { name: "DAY", type: "DATE" },
    ];
    const catalog: FixtureCatalog = {
      database: "SHOP",
      schemas: ["SALES"],
      tables: [
        table("SALES", "BOTH", { columns, clustering: "LINEAR(REGION, DAY, AT)" }),
        table("SALES", "NONE", { columns }),
      ],
    };
    const pages = await listed(await connect(await service({}, catalog)));
    expect(pages.flat().map(({ name, mainTime }) => [name, mainTime])).toEqual([
      ["BOTH", "DAY"],
      ["NONE", null],
    ]);
  });

  it("leaves out the keys of a schema with more than Snowflake shows, or that it may not ask for", async () => {
    const wide = table("SALES", "WIDE", {
      primaryKey: Array.from({ length: SHOWN_ROWS }, (_, index) =>
        index === 0 ? "ID" : `K${index}`,
      ),
    });
    const cut = await listed(
      await connect(await service({}, { ...CATALOG, schemas: ["SALES"], tables: [wide] })),
    );
    expect(cut[0]?.[0]?.columns[0]?.declaredPrimaryKey).toBe(false);
    const refused = await service({
      script: (submitted) =>
        submitted.statement.startsWith("SHOW")
          ? { refusal: { code: "003001", sqlState: "42501", message: "Insufficient privileges" } }
          : catalogAnswer(CATALOG, submitted),
    });
    const pages = await listed(await connect(refused), { schemas: ["SALES"] });
    expect(names(pages)).toHaveLength(5);
  });

  /** The statements of a listing, by what each reads. */
  const READS = {
    schemas: "INFORMATION_SCHEMA.SCHEMATA",
    tables: "INFORMATION_SCHEMA.TABLES",
    columns: "INFORMATION_SCHEMA.COLUMNS",
    keys: "SHOW PRIMARY KEYS",
    links: "SHOW IMPORTED KEYS",
  };
  const SALES = { ...CATALOG, schemas: ["SALES"] };
  /** How a listing ends, and what it had given by then. */
  const outcomeOf = async (connection: Connection) => {
    const given: string[] = [];
    try {
      for await (const page of connection.introspect()) given.push(...page.map(({ name }) => name));
      return { given, code: null };
    } catch (error) {
      return { given, code: (error as NoviError).code };
    }
  };

  it("fails, giving nothing, where any answer holds only part of what was asked", async () => {
    for (const [what, read] of Object.entries(READS)) {
      const handles = new Set<string>();
      const started: StandIn = await service(
        {
          rewrite: (text, arrived) => {
            const about = started.statements.find((each) => arrived.path.includes(each.handle));
            if (about?.submitted.statement.includes(read)) handles.add(about.handle);
            return handles.has(about?.handle ?? "") ? text.replace('"090001"', '"391908"') : text;
          },
        },
        SALES,
      );
      const { given, code } = await outcomeOf(await connect(started));
      expect({ what, given, code }).toEqual({ what, given: [], code: "datasource-unavailable" });
      expect(handles.size).toBe(1);
    }
  });

  it("is of every table and key, however few rows the account or the user lets a result have", async () => {
    const catalog: FixtureCatalog = {
      database: "SHOP",
      schemas: ["BIG", "SALES"],
      tables: [
        table("BIG", "T1"),
        table("SALES", "A", {
          foreignKeys: [{ columns: ["ID"], schema: "BIG", table: "T1", to: ["ID"] }],
        }),
        table("SALES", "B", {
          columns: ["REGION", "NUMBER"].map((name) => ({ name, type: "TEXT" })),
          foreignKeys: [
            { columns: ["REGION", "NUMBER"], schema: "BIG", table: "T1", to: ["ID", "NAME"] },
          ],
        }),
      ],
    };
    const whole = await listed(await connect(await service({}, catalog)));
    expect(names(whole)).toEqual(["BIG.T1", "SALES.A", "SALES.B"]);
    // One would lose every table; two, the second column of a key, which would be offered as a link.
    for (const rowsPerResultset of [1, 2]) {
      const started = await service({ ...SEEN, rowsPerResultset }, catalog);
      expect(await listed(await connect(started))).toEqual(whole);
      const sent = started.statements.map((each) => each.submitted.parameters.rows_per_resultset);
      expect(new Set(sent)).toEqual(new Set([0]));
    }
  });

  it("fails where a column it asked for is not in the answer", async () => {
    for (const [what, name] of [
      ["schemas", "name"],
      ["tables", "hybrid"],
      ["columns", "type"],
      ["keys", "column_name"],
    ] as const) {
      const started = await service(
        {
          script: (submitted) => {
            const answer = catalogAnswer(SALES, submitted);
            if (!submitted.statement.includes(READS[what]) || !answer || "refusal" in answer) {
              return answer;
            }
            const columns = answer.columns.map((column) =>
              column.name === name ? { ...column, name: "SOMETHING" } : column,
            );
            return { ...answer, columns };
          },
        },
        SALES,
      );
      const { given, code } = await outcomeOf(await connect(started));
      expect({ what, given, code }).toEqual({ what, given: [], code: "query-failed" });
    }
  });

  it("fails where a page does not go on from the last, or is out of order", async () => {
    const paged = (change: (rows: readonly Cell[][], page: number) => Cell[][]) => {
      let page = 0;
      return service({
        script: (submitted) => {
          const [schema, after] = submitted.bindings;
          const tables = submitted.statement.includes(READS.tables) && schema?.value === "BIG";
          // Whatever it is asked to go on after, a page from the start.
          const answer = catalogAnswer(
            CATALOG,
            tables && after !== undefined
              ? { ...submitted, bindings: [schema, { type: "TEXT", value: "" }] }
              : submitted,
          );
          if (!tables || !answer || "refusal" in answer || "count" in answer.rows) return answer;
          return { ...answer, rows: change(answer.rows, page++) };
        },
      });
    };
    const first = Array.from({ length: 100 }, (_, index) => `T${String(index).padStart(4, "0")}`);
    // The same page again: without an end, were it believed.
    expect(await outcomeOf(await connect(await paged((rows) => [...rows])))).toEqual({
      given: first,
      code: "datasource-unavailable",
    });
    const turned = await paged((rows) => [...rows].reverse());
    expect(await outcomeOf(await connect(turned))).toEqual({
      given: [],
      code: "datasource-unavailable",
    });
    const twice = await paged((rows) => rows.slice(0, 3).flatMap((row) => [row, row]));
    expect((await outcomeOf(await connect(twice))).code).toBe("datasource-unavailable");
  });

  it("fails where its keys could not be read, unless the role may not", async () => {
    const started = await service({
      script: (submitted) =>
        submitted.statement.startsWith("SHOW")
          ? { refusal: { code: "300002", sqlState: "XX000", message: "Internal error" } }
          : catalogAnswer(SALES, submitted),
    });
    expect(await outcomeOf(await connect(started))).toEqual({ given: [], code: "query-failed" });
  });

  it("holds no more of one answer than its bound", async () => {
    // Each under the most of one row, and together past the most of an answer.
    const wide = "x".repeat(15_000_000);
    const started = await standIn({
      script: () => ({
        columns: [{ name: "name", type: "TEXT" }],
        rows: { count: 6, row: (index) => [`${index}${wide}`] },
      }),
    });
    const error = await failure(firstPage(await connect(started)));
    expect(error).toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringMatching(/more in one answer than Novi reads/),
    });
  });

  /** `SALES` with the rows that hold columns changed, and the statements that asked for them. */
  const columnsGiven = async (change: (row: Cell[]) => unknown[][]) => {
    const asked: string[] = [];
    const started = await service({
      script: (submitted) => {
        const answer = catalogAnswer(SALES, submitted);
        if (!submitted.statement.includes(READS.columns) || !answer || "refusal" in answer) {
          return answer;
        }
        asked.push(submitted.bindings.map((each) => each.value).join(" "));
        return { ...answer, rows: (answer.rows as Cell[][]).flatMap(change) as Cell[][] };
      },
    });
    return { connection: await connect(started), asked };
  };

  it("lists a table whose columns it cannot read as not read, and goes on", async () => {
    // A row holds the table, the column, its type, and what else is known of it.
    const live = (then: (row: Cell[]) => unknown[][]) => (row: Cell[]) =>
      row[0] === "LIVE" ? then(row) : [row];
    const cases: [string, (row: Cell[]) => unknown[][], RegExp][] = [
      [
        "no type",
        live(([own, name, , ...rest]) => [[own, name, null, ...rest]]),
        /name or its type/,
      ],
      ["no name", live(([own, , ...rest]) => [[own, null, ...rest]]), /name or its type/],
      ["a short row", live((row) => [row, row.slice(0, 2)]), /in a form Novi cannot read/],
      ["a long row", live((row) => [[...row, "more"]]), /in a form Novi cannot read/],
      [
        "a cell of nothing",
        live(([own, name, ...rest]) => [[own, name, {}, ...rest.slice(1)]]),
        /in a form/,
      ],
      ["a row of no table", live((row) => [row, [null, ...row.slice(1)]]), /in a form/],
      ["one name twice", live((row) => [row, row]), /the same name/],
      ["no columns", live(() => []), /gave no columns/],
    ];
    for (const [what, change, why] of cases) {
      const { connection } = await columnsGiven(change);
      const tables = (await listed(connection)).flat();
      expect(
        tables.map(({ name }) => name),
        what,
      ).toEqual(["KEPT", "LIVE", "ORDERS", "OUTSIDE", "SEEN"]);
      for (const table of tables) {
        // None of its fields, keys, or order: the rest of the table is what a sync has of it.
        const unread = table.name === "LIVE";
        expect(table.unread !== undefined, `${what}: ${table.name}`).toBe(unread);
        expect(table.columns.length > 0, `${what}: ${table.name}`).toBe(!unread);
        if (unread) expect(table.unread, what).toMatch(why);
      }
    }
  });

  it("tells a table's fault from the service's before it says that a table cannot be read", async () => {
    // Rows that no table's name explains end the listing, and nothing of it is given.
    const started = await service({
      script: (submitted) => {
        if (!submitted.statement.includes(READS.columns)) return catalogAnswer(SALES, submitted);
        const answer = catalogAnswer(SALES, {
          ...submitted,
          bindings: [
            { type: "TEXT", value: "SALES" },
            { type: "TEXT", value: "LIVE" },
            { type: "TEXT", value: "LIVE" },
          ],
        });
        if (!answer || "refusal" in answer) return answer;
        return { ...answer, rows: (answer.rows as Cell[][]).map((row) => row.slice(0, 2)) };
      },
    });
    expect(await outcomeOf(await connect(started))).toEqual({ given: [], code: "query-failed" });
  });

  /** A private key locked with `passphrase`, as the form has it, and what no answer may give back of the two. */
  const lockedWith = (passphrase: string) => {
    const privateKey = createPrivateKey(KEYS.privateKey).export({
      type: "pkcs8",
      format: "pem",
      cipher: "aes-256-cbc",
      passphrase,
    }) as string;
    const secrets = [passphrase, privateKey, privateKey.split("\n")[3] ?? privateKey];
    return { settings: { privateKey, passphrase }, secrets };
  };
  /** The ones of `secrets` that `value` holds, wherever they stand in it. */
  const holding = (value: unknown, secrets: readonly string[]) => {
    const text = JSON.stringify(value);
    return secrets.filter((secret) => text.includes(JSON.stringify(secret).slice(1, -1)));
  };
  const said = (error: NoviError) => [error.toBody(), error.message, error.stack];
  const REPEATS = expect.stringMatching(/repeats a secret of this data source/);

  it("gives none of its tables where a name, a type, or a comment holds a secret of the form", async () => {
    const { settings, secrets } = lockedWith("81.36.279");
    const odd = (more: Partial<FixtureTable>): FixtureCatalog => ({
      ...SALES,
      tables: [table("SALES", "ORDERS", more)],
    });
    const column = { name: "ID", type: "NUMBER", precision: 38, scale: 0 };
    for (const secret of secrets) {
      const within = `a ${secret} b`;
      const cases: [string, FixtureCatalog][] = [
        ["a schema", { ...SALES, schemas: [within], tables: [] }],
        ["a table", { ...SALES, tables: [table("SALES", within)] }],
        // Which a sync that goes on later would go on from.
        [
          "a table that cannot be read",
          { ...SALES, tables: [table("SALES", within, { columns: [] })] },
        ],
        ["a table's comment", odd({ comment: within })],
        ["a table's clustering", odd({ clustering: `LINEAR("${within}")` })],
        ["a column", odd({ columns: [{ ...column, name: within }] })],
        ["a column's type", odd({ columns: [{ name: "ID", type: within }] })],
        ["a column's comment", odd({ columns: [{ ...column, comment: within }] })],
        [
          "a table a key goes to",
          odd({ foreignKeys: [{ columns: ["ID"], schema: "SALES", table: within, to: ["ID"] }] }),
        ],
      ];
      await Promise.all(
        cases.map(async ([what, catalog]) => {
          const connection = await connect(await service({}, catalog), settings);
          const given: IntrospectedTable[] = [];
          const error = await failure(
            (async () => {
              for await (const page of connection.introspect()) given.push(...page);
            })(),
          );
          expect({ what, given, message: error.message }).toEqual({
            what,
            given: [],
            message: REPEATS,
          });
          expect(holding(said(error), secrets), what).toEqual([]);
        }),
      );
    }
    // Digits a count is written with are no secret, though the passphrase's are the same.
    const counted = lockedWith("2345");
    const [page] = await listed(
      await connect(await service({}, odd({ rows: 123_456 })), counted.settings),
    );
    expect(page?.[0]?.rowEstimate).toBe(123_456);
  });

  it("repeats no secret of the form in what fails, whichever message or code holds one", async () => {
    const { settings, secrets } = lockedWith("open sesame, and quickly");
    // A message, the head of a long one, a code, a state.
    for (const secret of secrets) {
      for (const refusal of [
        { code: "000904", sqlState: "42000", message: `invalid identifier '${secret}'` },
        { code: "000904", sqlState: "42000", message: `${secret} `.repeat(400) },
        { code: secret, sqlState: secret, message: "It failed." },
      ]) {
        const started = await standIn({ script: () => ({ refusal }) });
        const connection = await connect(started, settings);
        for (const error of [await runFailure(connection), await failure(firstPage(connection))]) {
          expect(holding(said(error), secrets)).toEqual([]);
          expect(JSON.stringify(error.toBody()).length).toBeLessThan(20_000);
        }
      }
    }
  });

  it("shows no secret of the form as the name of a column, a version, or a choice; a row is data", async () => {
    // A passphrase that reads as a version does.
    const { settings, secrets } = lockedWith("81.36.279");
    for (const secret of secrets) {
      const started = await standIn({
        script: ({ statement }) => {
          const named = statement === "SELECT 1" || statement === "SELECT 2";
          const column = { name: statement === "SELECT 1" ? secret : "name", type: "TEXT" };
          return named || statement.startsWith("SHOW")
            ? { columns: [column], rows: [[secret]] }
            : undefined;
        },
      });
      const connection = await connect(started, settings);
      const choices = async () =>
        snowflakeDriver({ origin: started.origin }).listChoices?.(
          { ...SETTINGS, ...settings },
          context(),
          {
            list: "schemas",
            search: "",
            limit: 10,
            signal: new AbortController().signal,
            heldSecret: () => undefined,
          },
        );
      const versioned = await standIn({
        ...SEEN,
        rewrite: (text) => text.replace("9.40.1", JSON.stringify(secret).slice(1, -1)),
      });
      for (const work of [
        () => run(connection, "SELECT 1"),
        choices,
        async () => (await connect(versioned, settings)).test(),
      ]) {
        const error = await failure(work());
        expect(error.message).toEqual(REPEATS);
        expect(holding(said(error), secrets)).toEqual([]);
      }
      // What a person asks for is theirs to read.
      expect(await rowsOf(await run(connection, "SELECT 2"))).toEqual([[secret]]);
    }
    // Any other version is shown.
    expect(await (await connect(await standIn(), settings)).test()).toEqual({
      version: "Snowflake 9.40.1",
    });
  });

  it("offers a key of one column as a link, and none of a key of several", async () => {
    const column = (name: string) => ({ name, type: "NUMBER", precision: 38, scale: 0 });
    const catalog: FixtureCatalog = {
      database: "SHOP",
      schemas: ["SALES"],
      tables: [
        table("SALES", "ORDERS", {
          hybrid: true,
          columns: ["TENANT", "CUSTOMER", "SELLER", "BUYER"].map(column),
          foreignKeys: [
            {
              columns: ["TENANT", "CUSTOMER"],
              schema: "SALES",
              table: "CUSTOMERS",
              to: ["TENANT", "ID"],
            },
            // Two keys to one table are two links.
            { columns: ["SELLER"], schema: "SALES", table: "PEOPLE", to: ["ID"] },
            { columns: ["BUYER"], schema: "SALES", table: "PEOPLE", to: ["ID"] },
          ],
        }),
      ],
    };
    const links = async (script: Script) => {
      const [page] = await listed(await connect(await standIn({ script })));
      return page?.[0]?.foreignKeys.map((key) => `${key.column} to ${key.references.table}`);
    };
    expect(await links((submitted) => catalogAnswer(catalog, submitted))).toEqual([
      "SELLER to PEOPLE",
      "BUYER to PEOPLE",
    ]);
    // Rows that do not say which key each is of could be parts of one.
    for (const unsaid of ["fk_name", "key_sequence"]) {
      const without: Script = (submitted) => {
        const answer = catalogAnswer(catalog, submitted);
        if (!submitted.statement.includes(READS.links) || !answer || "refusal" in answer) {
          return answer;
        }
        const columns = answer.columns.map((each) =>
          each.name === unsaid ? { ...each, name: "other" } : each,
        );
        return { ...answer, columns };
      };
      expect(await links(without)).toEqual([]);
    }
  });

  it("stops at Snowflake when it is stopped", async () => {
    const started = await service({ script: () => NUMBERS(1, { runsFor: 60_000 }) });
    const connection = await connect(started);
    const controller = new AbortController();
    const work = failure(listed(connection, { signal: controller.signal }));
    await until(() => started.statements.length === 1);
    controller.abort();
    expect((await work).code).toBe("query-cancelled");
    await until(() => started.statements[0]?.state === "cancelled");
  });

  it("offers the names a form asks for, without a warehouse", async () => {
    const asked: string[] = [];
    const started = await standIn({
      script: ({ statement }) => {
        asked.push(statement);
        const rows: Cell[][] = ["INFORMATION_SCHEMA", "RAW", "SALES", "SALES_EU"].map((name) => [
          "2026-01-01",
          name,
        ]);
        return { columns: ["created_on", "name"].map((name) => ({ name, type: "TEXT" })), rows };
      },
    });
    const { listChoices } = snowflakeDriver({ origin: started.origin });
    const list = async (name: string, search: string, limit = 10) =>
      listChoices?.({ ...SETTINGS, warehouse: "", role: "" }, context(), {
        list: name,
        search,
        limit,
        signal: new AbortController().signal,
        heldSecret: () => undefined,
      });
    expect(await list("schemas", "sales")).toEqual({ choices: ["SALES", "SALES_EU"], more: 0 });
    expect(await list("warehouses", "", 2)).toEqual({
      choices: ["INFORMATION_SCHEMA", "RAW"],
      more: 2,
    });
    await list("databases", "");
    expect(asked).toEqual([
      'SHOW TERSE SCHEMAS IN DATABASE "SHOP"',
      "SHOW WAREHOUSES",
      "SHOW TERSE DATABASES",
    ]);
    // The user's own role, and no warehouse that is not there.
    const body = JSON.parse(started.requests[0]?.body ?? "");
    expect(Object.keys(body).sort()).toEqual(["database", "parameters", "statement", "timeout"]);
    await until(() => started.connections() === 0);
  });
});
