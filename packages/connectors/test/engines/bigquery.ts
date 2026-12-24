import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readServiceAccount, tokenRequest } from "../../src/drivers/bigquery/auth.ts";
import { bigqueryDriver, type ConnectContextOptions } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * BigQuery's part in the drivers' tests: the conformance suite in the
 * project of the service account whose key `NOVI_TEST_BIGQUERY_KEY` names (a
 * path to its JSON file), in a dataset of this process's own, kept in
 * `NOVI_TEST_BIGQUERY_LOCATION` (`US` unless it says). With no key, its cases
 * are skipped and say so; BigQuery's own tests run on a stand-in
 * (`bigquery.test.ts`).
 *
 * The account may run queries (BigQuery User) and make datasets (BigQuery
 * Data Editor), which the driver under test never does. Every statement reads
 * tables of a few rows: BigQuery bills ten megabytes for each table a
 * statement reads, however small, so the suite bills some tens of gigabytes
 * at the very most.
 */

/** The settings the BigQuery dialect declares (`@novi/sql`'s `bigquery.session`). */
const DIALECT_SETTINGS = { time_zone: "UTC" };

export const BIGQUERY: ConformanceDescriptor = {
  id: "bigquery",
  instances: [
    {
      name: "BigQuery",
      start: async () => {
        const path = process.env.NOVI_TEST_BIGQUERY_KEY;
        if (path === undefined || path === "") {
          return {
            lacking:
              "No BigQuery account: set NOVI_TEST_BIGQUERY_KEY to the path of a service account's key that may create datasets",
          };
        }
        return startAccount(await readFile(path, "utf8"));
      },
    },
  ],
};

/** The fixture, a statement each, in the dataset `d`. */
const fixture = (d: string): string[] => [
  `CREATE TABLE ${d}.customers (
     id INT64 NOT NULL,
     name STRING NOT NULL OPTIONS (description = 'Full name'),
     PRIMARY KEY (id) NOT ENFORCED
   ) CLUSTER BY id OPTIONS (description = 'People who buy')`,
  `CREATE TABLE ${d}.orders (
     id INT64 NOT NULL,
     customer_id INT64,
     total NUMERIC(12, 2),
     created_at DATETIME,
     PRIMARY KEY (id) NOT ENFORCED,
     FOREIGN KEY (customer_id) REFERENCES ${d}.customers (id) NOT ENFORCED
   )`,
  `CREATE VIEW ${d}.big_orders AS SELECT * FROM ${d}.orders WHERE total > 100`,
  `CREATE TABLE ${d}.types_demo (
     id INT64, small_int INT64, big_int INT64, ratio FLOAT64, amount NUMERIC(12, 2),
     wide BIGNUMERIC(38, 6), flag BOOL, day DATE, local_ts DATETIME, instant TIMESTAMP,
     clock TIME, doc JSON, bytes BYTES(16), label STRING(64)
   )`,
  `CREATE TABLE ${d}.digits (d INT64)`,
  `INSERT INTO ${d}.digits (d) SELECT d FROM UNNEST(GENERATE_ARRAY(0, 9)) AS d`,
  `INSERT INTO ${d}.customers (id, name) VALUES
     (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, "O'Brien; DROP TABLE customers")`,
  `INSERT INTO ${d}.orders (id, customer_id, total, created_at) VALUES
     (1, 1, 25.5, DATETIME '2024-01-02 10:00:00'),
     (2, 1, 150, DATETIME '2024-02-03 11:00:00'),
     (3, 2, 300.25, DATETIME '2024-03-04 12:00:00')`,
  `INSERT INTO ${d}.types_demo (id, small_int, big_int, ratio, amount, wide, flag, day, local_ts, instant, clock, doc, bytes, label)
   VALUES (1, 42, 9007199254740993, 1.25, 12345.67, BIGNUMERIC '12345678901234567890.123', TRUE,
     DATE '2024-03-10', DATETIME '2024-03-10 12:30:00', TIMESTAMP '2024-03-10 12:30:00+00',
     TIME '13:45:30', JSON '{"a": 1}', b'\\x01\\x02', 'héllo')`,
  `INSERT INTO ${d}.types_demo (id) VALUES (2)`,
];

/** Statements that make and drop the fixture, which the driver refuses to run. */
function administrator(key: string, location: string): (text: string) => Promise<void> {
  const account = readServiceAccount(key);
  let token: string | undefined;
  return async (text) => {
    if (token === undefined) {
      const answer = await fetch(`https://${account.token.host}${account.token.path}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenRequest(account, "jobs"),
      });
      if (!answer.ok) throw new Error(`Google refused the test account's key: ${answer.status}.`);
      token = ((await answer.json()) as { access_token: string }).access_token;
    }
    const answer = await fetch(
      `https://bigquery.googleapis.com/bigquery/v2/projects/${account.project}/queries`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: text, useLegacySql: false, location, timeoutMs: 60_000 }),
      },
    );
    const said = (await answer.json()) as { jobComplete?: boolean; error?: { message: string } };
    if (said.jobComplete !== true) {
      throw new Error(`${text}: ${said.error?.message ?? "not done in a minute"}`);
    }
  };
}

/** `count` copies of the fixture's ten digits side by side: ten to that many rows. */
const digits = (count: number): string =>
  Array.from({ length: count }, (_, place) => `digits AS p${place}`).join(", ");

/** The whole numbers from 1 to `count`, as `g`, read from a table so that a statement has read something. */
function numbers(count: number): string {
  const places = Math.max(1, Math.ceil(Math.log10(count + 1)));
  const value = Array.from({ length: places }, (_, place) => `p${place}.d * ${10 ** place}`);
  return `(SELECT ${value.join(" + ")} + 1 AS g FROM ${digits(places)}) AS numbers WHERE g <= ${count}`;
}

async function startAccount(key: string): Promise<Engine> {
  const location = process.env.NOVI_TEST_BIGQUERY_LOCATION || "US";
  const dataset = `novi_conformance_${process.pid}`;
  const run = administrator(key, location);
  await run(`DROP SCHEMA IF EXISTS ${dataset} CASCADE`);
  await run(`CREATE SCHEMA ${dataset}`);
  for (const text of fixture(dataset)) await run(text);
  const config = { key, location, dataset, maxGigabytes: 1, maxConnections: 1 };
  const contextWith = (options: ConnectContextOptions = {}) =>
    contextFor("bigquery", { session: { settings: DIALECT_SETTINGS }, ...options });
  // A text BigQuery answered in the last day is answered from what it kept,
  // which reads nothing: each is made another by its number.
  let statements = 0;
  const once = (text: string) => `/* ${process.pid}.${++statements} */ ${text}`;
  // The key of an account Google knows, made here and so not one it takes.
  const stranger = JSON.stringify({
    ...(JSON.parse(key) as Record<string, unknown>),
    private_key: generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).privateKey,
  });
  // Ten digits a row: ten thousand million rows, which takes several seconds.
  const busy = Array.from({ length: 10 }, (_, place) => `p${place}.d`).join(" + ");
  return {
    driver: bigqueryDriver(),
    config,
    context: contextWith(),
    param: (n) => `@p${n}`,
    get slowQuery() {
      return once(`SELECT SUM(MOD(${busy}, 7)) AS n FROM ${digits(10)}`);
    },
    manyRows: (count) =>
      once(
        `SELECT g AS x, CONCAT('row ', CAST(g AS STRING)) AS label FROM ${numbers(count)} ORDER BY g`,
      ),
    wideRows: (count, width) =>
      once(`SELECT g AS x, REPEAT('x', ${width}) AS label FROM ${numbers(count)} ORDER BY g`),
    unevenRows: (count, most) =>
      once(
        `SELECT g AS x, REPEAT('x', MOD(g * 7919, ${most})) AS label FROM ${numbers(count)} ORDER BY g`,
      ),
    denseRows: (count) => once(`SELECT CAST(MOD(g, 2) AS BIGNUMERIC) AS x FROM ${numbers(count)}`),
    engineLimit: {
      lacking:
        "A statement cannot read its own job's time limit; the driver's own tests check that it is sent",
    },
    schema: dataset,
    comments: true,
    wideDecimals: true,
    createdAt: "local",
    timeBounds: [
      ["SELECT DATE '0001-01-01'", Date.parse("0001-01-01")],
      ["SELECT DATE '9999-12-31'", Date.parse("9999-12-31")],
      ["SELECT DATETIME '0001-01-01 00:00:00'", Date.parse("0001-01-01T00:00:00Z")],
      ["SELECT TIMESTAMP '0001-01-01 00:00:00+00'", Date.parse("0001-01-01T00:00:00Z")],
      ["SELECT TIMESTAMP '9999-12-31 23:59:59.999999+00'", Date.parse("9999-12-31T23:59:59.999Z")],
      ["SELECT TIMESTAMP '1969-12-31 23:59:59.999999+00'", -1],
      ["SELECT TIME '00:00:00'", "00:00:00"],
      ["SELECT TIME '23:59:59'", "23:59:59"],
    ],
    declaresKeys: true,
    stopWithinMs: 5000,
    rowPastRoom: "engine",
    confirmsStops: true,
    readIn: "bytes",
    running: {
      lacking:
        "No reader of a project's running jobs is written: none could be checked against an account here",
    },
    // Reads every digit, then divides by zero. It takes longer than the first
    // answer waits: only a job that has been named says what it read once it failed.
    get failsAfterReading() {
      return once(`SELECT DIV(1, COUNTIF(${busy} >= 0) - 10000000000) AS x FROM ${digits(10)}`);
    },
    failures: [
      {
        name: "a key Google does not take",
        config: { ...config, key: stranger },
        code: "datasource-unavailable",
        message: /refused the service account's key/,
      },
      {
        name: "a project there is none of",
        config: { ...config, project: "novi-no-such-project-0" },
        code: "datasource-unavailable",
        message: /novi-no-such-project-0|may not/,
      },
      {
        name: "a cloud metadata address",
        config,
        context: contextWith({
          lookup: async () => [{ address: "169.254.169.254", family: 4 }],
        }),
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config,
        context: contextWith({ allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "no key",
        config: { ...config, key: "" },
        code: "invalid-request",
        message: /key/,
      },
    ],
    stop: () => run(`DROP SCHEMA IF EXISTS ${dataset} CASCADE`),
  };
}
