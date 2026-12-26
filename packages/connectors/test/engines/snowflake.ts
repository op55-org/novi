import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { FormValue, ParamKind } from "@novi/core";
import { Api, hostOf } from "../../src/drivers/snowflake/api.ts";
import { Secrets } from "../../src/drivers/snowflake/secrets.ts";
import { readPrivateKey, Tokens } from "../../src/drivers/snowflake/sign-in.ts";
import { Statement } from "../../src/drivers/snowflake/statement.ts";
import { type Connection, collect, snowflakeDriver } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine, Lacking } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";
import { SCHEMA } from "../support/snowflake-fixture.ts";
import type { WorkerData } from "../support/snowflake-worker.ts";

/**
 * Snowflake's part in the drivers' tests: the conformance suite on a
 * stand-in for its SQL API, which runs no SQL but answers what the fixture
 * holds (`support/snowflake-standin.ts`), and on an account
 * `NOVI_TEST_SNOWFLAKE_URL` names, in a schema this run makes and drops:
 *
 * `snowflake://USER@ACCOUNT/DATABASE?warehouse=WAREHOUSE&role=ROLE&key=/path/to/key.p8`
 *
 * With none, the account's cases are skipped and say so.
 */

/** The parameters the Snowflake dialect declares (`@novi/sql`'s `snowflake.session`). */
export const DIALECT_SETTINGS = { timezone: "UTC" };

/** A key pair as an administrator makes one, in PEM. */
export const keyPair = (bits = 2048) =>
  generateKeyPairSync("rsa", {
    modulusLength: bits,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

/** The type each kind of parameter is cast to, as the dialect binds it. */
const CASTS: Partial<Record<ParamKind, string>> = {
  text: "VARCHAR",
  integer: "NUMBER(38, 0)",
  number: "FLOAT",
  boolean: "BOOLEAN",
};

const context = () => contextFor("snowflake", { session: { settings: DIALECT_SETTINGS } });

/** The whole numbers from 1 to `count`, as `g`. */
const numbers = (count: number) =>
  `(SELECT ROW_NUMBER() OVER (ORDER BY SEQ8()) AS g FROM TABLE(GENERATOR(ROWCOUNT => ${count})))`;

/** What both the stand-in and an account are asked, in Snowflake's SQL. */
const STATEMENTS = {
  param: (_n: number, kind: ParamKind) => `CAST(? AS ${CASTS[kind] ?? "VARCHAR"})`,
  // Makes rows for ten minutes, and returns one at the end.
  slowQuery: "SELECT COUNT(SEQ8()) FROM TABLE(GENERATOR(TIMELIMIT => 600))",
  manyRows: (count: number) =>
    `SELECT g AS "x", 'row ' || CAST(g AS VARCHAR) AS "label" FROM ${numbers(count)} ORDER BY g`,
  wideRows: (count: number, width: number) =>
    `SELECT g AS "x", REPEAT('x', ${width}) AS "label" FROM ${numbers(count)} ORDER BY g`,
  unevenRows: (count: number, most: number) =>
    `SELECT g AS "x", REPEAT('x', MOD(g * 7919, ${most})) AS "label" FROM ${numbers(count)} ORDER BY g`,
  denseRows: (count: number) =>
    `SELECT CAST(MOD(g, 2) AS NUMBER(38, 0)) AS "x" FROM ${numbers(count)}`,
  // Its columns' names are in small letters, which Snowflake reads only in quotes.
  typesDemo: 'SELECT * FROM "types_demo" ORDER BY "id"',
  timeBounds: [
    ["SELECT DATE '0001-01-01'", Date.parse("0001-01-01")],
    ["SELECT DATE '9999-12-31'", Date.parse("9999-12-31")],
    ["SELECT CAST('0001-01-01 00:00:00' AS TIMESTAMP_NTZ)", Date.parse("0001-01-01")],
    [
      "SELECT CAST('9999-12-31 23:59:59.999999999' AS TIMESTAMP_NTZ)",
      Date.parse("9999-12-31T23:59:59.999Z"),
    ],
    ["SELECT CAST('1969-12-31 23:59:59.9 +00:00' AS TIMESTAMP_TZ)", -100],
    ["SELECT CAST('00:00:00' AS TIME)", "00:00:00"],
    ["SELECT CAST('23:59:59.999999999' AS TIME)", "23:59:59.999999999"],
  ],
} satisfies Partial<Engine>;

/** What holds of Snowflake wherever it answers. */
const COMMON = {
  ...STATEMENTS,
  schema: SCHEMA,
  comments: true,
  wideDecimals: true,
  createdAt: "local",
  declaresKeys: true,
  rowPastRoom: "engine",
  confirmsStops: true,
  engineLimit: {
    lacking: "Snowflake has no function that says the time limit a statement was submitted with",
  },
  failsAfterReading: { lacking: "The SQL API does not say what a statement read" },
} satisfies Partial<Engine>;

export const SNOWFLAKE: ConformanceDescriptor = {
  id: "snowflake",
  instances: [
    { name: "Snowflake (stand-in)", start: startOnStandIn },
    {
      name: "Snowflake",
      start: async () => {
        const address = process.env.NOVI_TEST_SNOWFLAKE_URL;
        if (address === undefined || address === "") {
          return { lacking: "No Snowflake account: set NOVI_TEST_SNOWFLAKE_URL to run it on one" };
        }
        return startOnAccount(address);
      },
    },
  ],
};

async function startOnStandIn(): Promise<Engine> {
  const { publicKey, privateKey } = keyPair();
  const workerData: WorkerData = {
    account: "myorg-my_account",
    user: "novi",
    publicKeyPem: publicKey,
    warehouse: "NOVI_WH",
    database: "SHOP",
  };
  const worker = new Worker(new URL("../support/snowflake-worker.ts", import.meta.url), {
    workerData,
  });
  const asked = new Map<number, (running: boolean) => void>();
  const origin = await new Promise<string>((resolve, reject) => {
    worker.once("error", reject);
    worker.on("message", (message: { origin: string } | { ask: number; running: boolean }) => {
      if ("origin" in message) resolve(message.origin);
      else {
        asked.get(message.ask)?.(message.running);
        asked.delete(message.ask);
      }
    });
  });
  const config = {
    account: workerData.account,
    user: workerData.user,
    privateKey,
    warehouse: workerData.warehouse,
    database: workerData.database,
    maxConnections: 1,
  };
  return {
    ...COMMON,
    driver: snowflakeDriver({ origin }),
    config,
    context: context(),
    running: async (runId) => {
      const running = await new Promise<boolean>((resolve) => {
        const ask = Math.random();
        asked.set(ask, resolve);
        worker.postMessage({ ask, tag: `novi-run-${runId}` });
      });
      return running ? 1 : null;
    },
    stopWithinMs: 3000,
    failures: failures(config),
    stop: async () => {
      await worker.terminate();
    },
  };
}

/** Settings each wrong in one thing. */
function failures(config: FormValue): Engine["failures"] {
  return [
    {
      name: "a key that is not the user's",
      config: { ...config, privateKey: keyPair().privateKey },
      code: "datasource-unavailable",
      message: /does not match a public key/,
    },
    {
      name: "a user the account does not have",
      config: { ...config, user: "nobody_here" },
      code: "datasource-unavailable",
      message: /no user named nobody_here/,
    },
    {
      name: "a warehouse that is not there",
      config: { ...config, warehouse: "NOWHERE" },
      code: "datasource-unavailable",
      message: /no warehouse named NOWHERE/,
    },
    {
      name: "a database that is not there",
      config: { ...config, database: "NOWHERE" },
      code: "datasource-unavailable",
      message: /no database named NOWHERE/,
    },
    {
      name: "a host the operator does not allow",
      config,
      context: contextFor("snowflake", { allowedHosts: ["db.internal"] }),
      code: "forbidden",
      message: /NOVI_ALLOWED_HOSTS/,
    },
    {
      name: "no account",
      config: { ...config, account: "" },
      code: "invalid-request",
      message: /account identifier/,
    },
    {
      name: "no private key",
      config: { ...config, privateKey: undefined },
      code: "invalid-request",
      message: /private key/,
    },
  ] as Engine["failures"];
}

/** The connection form's settings for the account an address names. */
export function accountSettings(address: string): FormValue {
  const url = new URL(address);
  const keyFile = url.searchParams.get("key");
  if (keyFile === null) throw new Error("NOVI_TEST_SNOWFLAKE_URL names no key file (`key=`).");
  const role = url.searchParams.get("role");
  return {
    account: url.hostname,
    user: decodeURIComponent(url.username),
    privateKey: readFileSync(keyFile, "utf8"),
    warehouse: url.searchParams.get("warehouse") ?? "",
    database: decodeURIComponent(url.pathname.slice(1)),
    ...(role === null ? {} : { role }),
  };
}

/** The fixture's statements, in a schema that is there. */
const fixture = (schema: string): string[] => [
  `CREATE TABLE ${schema}."customers" (
    "id" NUMBER(38, 0) NOT NULL PRIMARY KEY,
    "name" VARCHAR(256) NOT NULL COMMENT 'Full name'
  ) CLUSTER BY ("id") COMMENT = 'People who buy'`,
  `CREATE TABLE ${schema}."orders" (
    "id" NUMBER(38, 0) NOT NULL PRIMARY KEY,
    "customer_id" NUMBER(38, 0) REFERENCES ${schema}."customers" ("id"),
    "total" NUMBER(12, 2),
    "created_at" TIMESTAMP_NTZ(9)
  )`,
  `CREATE VIEW ${schema}."big_orders" AS SELECT * FROM ${schema}."orders" WHERE "total" > 100`,
  `CREATE TABLE ${schema}."branches" (
    "region" NUMBER(38, 0) NOT NULL, "number" NUMBER(38, 0) NOT NULL,
    PRIMARY KEY ("region", "number")
  )`,
  `CREATE TABLE ${schema}."visits" (
    "id" NUMBER(38, 0) NOT NULL PRIMARY KEY, "region" NUMBER(38, 0), "branch" NUMBER(38, 0),
    FOREIGN KEY ("region", "branch") REFERENCES ${schema}."branches" ("region", "number")
  )`,
  `INSERT INTO ${schema}."customers" VALUES
    (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers')`,
  `INSERT INTO ${schema}."orders" VALUES
    (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'),
    (3, 2, 300.25, '2024-03-04 12:00:00')`,
  `CREATE TABLE ${schema}."types_demo" AS SELECT
    1 AS "id", CAST(42 AS NUMBER(38, 0)) AS "small_int",
    CAST(9007199254740993 AS NUMBER(38, 0)) AS "big_int", CAST(1.25 AS FLOAT) AS "ratio",
    CAST(12345.67 AS NUMBER(12, 2)) AS "amount",
    CAST('12345678901234567890.123' AS NUMBER(38, 6)) AS "wide", TRUE AS "flag",
    DATE '2024-03-10' AS "day", CAST('2024-03-10 12:30:00' AS TIMESTAMP_NTZ) AS "local_ts",
    CAST('2024-03-10 12:30:00 +00:00' AS TIMESTAMP_LTZ) AS "instant",
    CAST('13:45:30' AS TIME) AS "clock", PARSE_JSON('{"a": 1}') AS "doc",
    TO_BINARY('0102', 'HEX') AS "bytes", CAST('héllo' AS VARCHAR(64)) AS "label"`,
  `INSERT INTO ${schema}."types_demo" ("id") VALUES (2)`,
  // The suite names the tables without quotes, which Snowflake reads as capitals.
  `CREATE VIEW ${schema}.CUSTOMERS (ID, NAME) AS SELECT "id", "name" FROM ${schema}."customers"`,
  `CREATE VIEW ${schema}.ORDERS (CREATED_AT) AS SELECT "created_at" FROM ${schema}."orders"`,
];

/**
 * Runs statements in the account a test names, writes included: through the
 * driver's own requests, without the gate its runs go through.
 */
function administrator(address: string): (text: string) => Promise<void> {
  const settings = accountSettings(address) as Record<string, string>;
  const { account = "", user = "", privateKey = "", warehouse, database = "", role } = settings;
  const host = hostOf(account);
  const tokens = new Tokens({ account, user, key: readPrivateKey(privateKey, undefined) });
  const api = new Api(
    {
      host,
      port: 443,
      plain: false,
      ca: undefined,
      size: 1,
      tokens,
      named: { host, where: host, user, role, warehouse },
      secrets: new Secrets(tokens.mark, privateKey, undefined),
    },
    context(),
  );
  return async (text) => {
    const statement = new Statement(api, {
      text,
      params: [],
      kinds: [],
      database,
      warehouse,
      role,
      parameters: DIALECT_SETTINGS,
      limitMs: 120_000,
    });
    const answer = await statement.run().catch((error: unknown) => {
      throw api.translate(error, text);
    });
    answer.resume();
  };
}

/**
 * The fixture in an account, made and dropped through the role of the
 * address, in a schema no one else has: its name is made for this run, a
 * schema that already has it is never replaced but fails the run, and only
 * the one made here is dropped.
 */
async function startOnAccount(address: string): Promise<Engine | Lacking> {
  const settings = accountSettings(address);
  const administer = administrator(address);
  const own = `${SCHEMA}_${process.pid}_${randomBytes(4).toString("hex")}`;
  const schema = `"${own}"`;
  await administer(`CREATE SCHEMA ${schema}`);
  const drop = () => administer(`DROP SCHEMA ${schema}`);
  try {
    for (const statement of fixture(schema)) await administer(statement);
  } catch (error) {
    await drop();
    throw error;
  }
  const config = { ...settings, maxConnections: 1 };
  const driver = snowflakeDriver();
  // The suite's names are looked up in the fixture's schema.
  const placed = (text: string) =>
    text
      .replace(/\bFROM (customers|orders)\b/g, `FROM ${schema}.$1`)
      .replace('FROM "types_demo"', `FROM ${schema}."types_demo"`);
  return {
    ...COMMON,
    schema: own,
    driver: {
      ...driver,
      async connect(value, given) {
        const connection = await driver.connect(value, given);
        const run: Connection["run"] = (request, options) =>
          connection.run(
            request.kind === "sql" && typeof request.text === "string"
              ? { ...request, text: placed(request.text) }
              : request,
            options,
          );
        return {
          run,
          test: () => connection.test(),
          introspect: (options) => connection.introspect(options),
          close: () => connection.close(),
        };
      },
    },
    config,
    context: context(),
    running: async (runId) => {
      const connection = await driver.connect(settings, context());
      try {
        const handle = await connection.run(
          {
            kind: "sql",
            text: `SELECT COUNT(*) FROM TABLE(INFORMATION_SCHEMA.QUERY_HISTORY_BY_USER(RESULT_LIMIT => 1000))
              WHERE QUERY_TAG = CAST(? AS VARCHAR) AND UPPER(EXECUTION_STATUS) IN ('RUNNING', 'QUEUED', 'RESUMING_WAREHOUSE', 'BLOCKED')`,
            params: [`novi-run-${runId}`],
            kinds: ["text"],
          },
          { runId: "watching", signal: new AbortController().signal, timeoutMs: 20_000 },
        );
        const { columns } = await collect(handle, {
          maxRows: 1,
          maxBytes: 1000,
          timeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        const data = columns[0]?.data;
        return Array.isArray(data) && Number(data[0]) > 0 ? 1 : null;
      } finally {
        await connection.close();
      }
    },
    stopWithinMs: 5000,
    failures: failures(settings),
    stop: drop,
  };
}
