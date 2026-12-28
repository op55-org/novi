import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FormValue, isNoviError } from "@novi/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  amazonDynamoDb,
  checkScope,
  createConnectContext,
  createServiceFetch,
  type DynamoDbOptions,
  type SyncedContext,
} from "../src/index.ts";
import { awsError, isDynamoEndpoint } from "../src/synced/kinds/dynamodb/aws.ts";
import { ItemColumns, jsonOf, plainNumber } from "../src/synced/kinds/dynamodb/items.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { DynamoStandIn, item, STAND_IN_KEY, wire } from "./support/dynamodb-standin.ts";
import { closeNetwork, refused, throughFetch } from "./support/no-network.ts";

// Its many copies are written and read within this process (`support/hosts-within.ts`).
vi.mock("node:child_process", async (original) =>
  (await import("./support/hosts-within.ts")).withHostsWithin(await original()),
);

/**
 * Amazon DynamoDB against a stand-in serving DynamoDB's and STS's
 * documented shapes and checking every signature
 * (`support/dynamodb-standin.ts`). Nothing here reaches AWS;
 * `dynamodb.live.test.ts` does, given a table.
 */

// The kind, and the AWS SDK inside it, reach the stand-in only through the service fetch.
afterAll(closeNetwork());

const root = mkdtempSync(join(tmpdir(), "novi-dynamodb-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let standIn: DynamoStandIn;
let waits: number[] = [];
/** The clock requests and the read ceiling wait by: a wait passes at once, and moves it on. */
let clock = 0;
const pages: { segment: number; items: number; units: number }[] = [];

const sleep = async (ms: number) => {
  waits.push(ms);
  clock += ms;
};

function service(serverCredentials = false): SyncedContext {
  return throughFetch({
    fetch: createServiceFetch(createConnectContext({ allowedHosts: ["127.0.0.1"] }), {
      loopbackHttp: "any",
      now: () => clock,
      sleep,
    }),
    serverCredentials,
  });
}

const options = (): DynamoDbOptions => ({
  stsEndpoint: standIn.origin,
  dynamoEndpoint: standIn.origin,
  now: () => clock,
  sleep,
  onPage: (page) => pages.push(page),
});

const kind = () => amazonDynamoDb(options());

const KEYS = (): FormValue => ({
  region: "eu-west-1",
  signIn: "keys",
  accessKeyId: STAND_IN_KEY.accessKeyId,
  secretAccessKey: STAND_IN_KEY.secretAccessKey,
  tables: "all",
  endpoint: standIn.origin,
});

function harnessFor(config: FormValue = KEYS(), serverCredentials = false): CopyHarness {
  return new CopyHarness({
    folder: mkdtempSync(join(root, "source-")),
    kind: kind(),
    config,
    service: service(serverCredentials),
  });
}

/** The error a connection test of `config` fails with. */
async function testFails(config: FormValue, serverCredentials = false): Promise<unknown> {
  try {
    const connection = await kind().connect(config, service(serverCredentials));
    try {
      await connection.test(AbortSignal.timeout(30_000));
    } finally {
      await connection.close();
    }
  } catch (error) {
    return error;
  }
  throw new Error("The test passed.");
}

beforeEach(async () => {
  standIn = await new DynamoStandIn({
    roles: {
      "arn:aws:iam::123456789012:role/novi-reader": null,
      "arn:aws:iam::123456789012:role/partner": "ext-4417",
    },
  }).start();
  waits = [];
  pages.length = 0;
  clock = 1_000_000;
  standIn.define("orders", {
    partition: { name: "customer", type: "S" },
    sort: { name: "order_no", type: "N" },
  });
  standIn.put(
    "orders",
    item({
      customer: "ann",
      order_no: 1,
      total: { N: "12.5" },
      paid: true,
      note: null,
      lines: [{ sku: "A-1", qty: 2 }],
      tags: { SS: ["gift", "rush"] },
      sizes: { NS: ["1", "2.5"] },
      photo: new Uint8Array([1, 2, 3]),
      code: "x1",
      big: { N: "123456789012345678901234567890.25" },
    }),
    item({
      customer: "bo",
      order_no: 2,
      total: { N: "7" },
      paid: false,
      code: { N: "41" },
      big: { N: "1E+40" },
    }),
    item({ customer: "cy", order_no: 3, total: { N: "0.125" } }),
  );
});
afterEach(() => standIn.stop());

describe("Amazon DynamoDB", () => {
  it("copies each table with its key, its columns found in its items, and every number exact", async () => {
    const harness = harnessFor();
    expect(await harness.pass()).toMatchObject({ finished: true, rows: 3 });
    const table = harness.published?.declaration.tables.find((each) => each.name === "orders");
    expect(table?.key).toEqual(["customer", "order_no"]);
    expect(
      Object.fromEntries((table?.columns ?? []).map((column) => [column.name, column.type])),
    ).toEqual({
      customer: "text",
      order_no: "integer",
      total: "decimal",
      paid: "boolean",
      lines: "json",
      tags: "json",
      sizes: "json",
      photo: "text",
      code: "text",
      big: "text",
    });
    const described = (name: string) =>
      table?.columns.find((column) => column.name === name)?.description;
    expect(described("code")).toBe(
      "Items hold numbers and text here, so it is kept as text, each value as it reads.",
    );
    expect(described("big")).toMatch(/^Numbers too large or too precise to share one decimal type/);
    expect(described("photo")).toMatch(/^Binary data, which Novi does not copy/);
    expect(
      await harness.query(
        "SELECT customer, order_no, CAST(total AS VARCHAR), paid, CAST(lines AS VARCHAR), CAST(tags AS VARCHAR), CAST(sizes AS VARCHAR), photo, code, big FROM orders ORDER BY customer",
      ),
    ).toEqual([
      [
        "ann",
        1n,
        "12.500",
        true,
        '[{"sku":"A-1","qty":2}]',
        '["gift","rush"]',
        "[1,2.5]",
        "<3 bytes>",
        "x1",
        "123456789012345678901234567890.25",
      ],
      ["bo", 2n, "7.000", false, null, null, null, null, "41", "1E+40"],
      ["cy", 3n, "0.125", null, null, null, null, null, null, null],
    ]);
    // SQL written by hand reads inside lists and maps with DuckDB's JSON functions.
    expect(
      await harness.query(
        "SELECT lines->>'$[0].sku', json_array_length(tags), CAST(lines->'$[0].qty' AS INTEGER) FROM orders WHERE customer = 'ann'",
      ),
    ).toEqual([["A-1", 2n, 2]]);
    // A null is missing: no column holds only nulls.
    expect(table?.columns.some((column) => column.name === "note")).toBe(false);
    expect(refused).toEqual([]);
  });

  it("drops an attribute no item holds any more, and reads deletions, at the next sync", async () => {
    const harness = harnessFor();
    await harness.pass();
    standIn.remove("orders", wire("bo"), wire(2));
    standIn.put("orders", item({ customer: "ann", order_no: 1, total: { N: "3" } }));
    await harness.pass();
    const table = harness.published?.declaration.tables.find((each) => each.name === "orders");
    expect(table?.columns.map((column) => column.name)).toEqual(["customer", "order_no", "total"]);
    expect(
      await harness.query("SELECT customer, CAST(total AS VARCHAR) FROM orders ORDER BY 1"),
    ).toEqual([
      ["ann", "3.000"],
      ["cy", "0.125"],
    ]);
  });

  it("leaves no byte of a deleted item in the next copy's file, which begins empty", async () => {
    const marker = `DELETED-${randomBytes(24).toString("hex")}`;
    const filler = Array.from({ length: 500 }, (_, index) =>
      item({ customer: `p${index}`, order_no: index, note: randomBytes(12).toString("hex") }),
    );
    standIn.put("orders", ...filler, item({ customer: "erase", order_no: 0, note: marker }));
    const harness = harnessFor();
    await harness.pass();
    const holds = () => readFileSync(harness.published?.file ?? "").includes(Buffer.from(marker));
    expect(holds()).toBe(true);

    standIn.remove("orders", wire("erase"), wire(0));
    await harness.pass();
    expect(await harness.query(`SELECT count(*) FROM orders WHERE customer = 'erase'`)).toEqual([
      [0n],
    ]);
    expect(holds()).toBe(false);
  });

  it("splits a table into one for each kind of item, each with only its own columns", async () => {
    standIn.define("AppData", {
      partition: { name: "PK", type: "S" },
      sort: { name: "SK", type: "S" },
    });
    standIn.put(
      "AppData",
      item({
        PK: "CUST#1",
        SK: "PROFILE",
        type: "customer",
        name: "Ann",
        email: "ann@example.com",
      }),
      item({ PK: "CUST#1", SK: "ORDER#1", type: "order", total: { N: "20" }, status: "paid" }),
      item({ PK: "CUST#1", SK: "ORDER#2", type: "order", total: { N: "5" }, status: "open" }),
      item({ PK: "CUST#2", SK: "PROFILE", type: "customer", name: "Bo" }),
      item({ PK: "META", SK: "VERSION", schema: { N: "3" } }),
    );
    const harness = harnessFor({
      ...KEYS(),
      tables: "chosen",
      tableNames: "AppData",
      splits: "AppData: type",
    });
    await harness.pass();
    const tables = harness.published?.declaration.tables ?? [];
    expect(
      tables.map((table) => [table.name, table.columns.map((column) => column.name)]).sort(),
    ).toEqual([
      ["AppData customer", ["PK", "SK", "name", "email"]],
      ["AppData order", ["PK", "SK", "total", "status"]],
      ["AppData without type", ["PK", "SK", "schema"]],
    ]);
    expect(
      await harness.query('SELECT SK, total, status FROM "AppData order" ORDER BY SK'),
    ).toEqual([
      ["ORDER#1", 20n, "paid"],
      ["ORDER#2", 5n, "open"],
    ]);
    // One read of the table made every part.
    expect(standIn.count("Scan")).toBe(1);
  });

  it("splits on the exact attribute and refuses repeated table names in a submitted split", async () => {
    standIn.define("Shop", { partition: { name: "id", type: "S" } });
    standIn.put("Shop", item({ id: "1", " type:kind,code ": "order", "type:kind,code": "wrong" }));
    const harness = harnessFor({
      ...KEYS(),
      tables: "chosen",
      tableNames: "Shop",
      splits: "Shop:  type:kind,code ",
    });
    await harness.pass();
    expect(harness.published?.declaration.tables.map((table) => table.name)).toEqual([
      "Shop order",
    ]);
    expect(await testFails({ ...KEYS(), splits: "Shop: first\n Shop : second" })).toMatchObject({
      details: { field: "splits" },
      message: expect.stringContaining("split twice"),
    });
  });

  it("says before the first sync what one will read, in one line", async () => {
    standIn.define("events", { partition: { name: "id", type: "S" } });
    standIn.put(
      "events",
      ...Array.from({ length: 200 }, (_, index) =>
        item({ id: `e${index}`, body: "x".repeat(400) }),
      ),
    );
    const connection = await kind().connect(
      { ...KEYS(), tables: "chosen", tableNames: "events" },
      service(),
    );
    try {
      expect(await connection.test(AbortSignal.timeout(30_000))).toEqual({
        version: "events: 200 items, 80 KB. A sync reads about 10 read units, in about a minute.",
      });
    } finally {
      await connection.close();
    }
  });

  it("reads within the ceiling, in segments, paying for each page with what DynamoDB says it cost", async () => {
    standIn.define("big", { partition: { name: "id", type: "S" } });
    standIn.put(
      "big",
      ...Array.from({ length: 2_000 }, (_, index) =>
        item({ id: `i${index}`, body: "y".repeat(2_000) }),
      ),
    );
    // About 4 MB at 10 read units a second: pages of about 40 items, and waits between them.
    const slow = harnessFor({ ...KEYS(), tables: "chosen", tableNames: "big", readCeiling: 10 });
    const startedAt = clock;
    await slow.pass();
    expect(await slow.value("SELECT count(*) FROM big")).toBe(2_000n);
    const units = pages.reduce((sum, page) => sum + page.units, 0);
    expect(units).toBe(standIn.units);
    // Waited about as long as the units take at the ceiling (the first page is not waited for).
    const waited = clock - startedAt;
    expect(waited / 1000).toBeGreaterThanOrEqual((units - 20) / 10);
    expect(waited / 1000).toBeLessThanOrEqual(units / 10 + 2);
    expect(Math.max(...pages.map((page) => page.items))).toBeLessThanOrEqual(41);
    expect(new Set(pages.map((page) => page.segment))).toEqual(new Set([0]));

    // A high ceiling reads the same table in fewer, larger pages, waiting less.
    pages.length = 0;
    const before = clock;
    const fast = harnessFor({ ...KEYS(), tables: "chosen", tableNames: "big", readCeiling: 4_000 });
    await fast.pass();
    expect(await fast.value("SELECT count(DISTINCT id) FROM big")).toBe(2_000n);
    expect(pages.length).toBeLessThan(10);
    expect(clock - before).toBeLessThan(waited / 10);
  });

  it("waits through the shared fetch when DynamoDB throttles, and never retries in the SDK too", async () => {
    const harness = harnessFor({ ...KEYS(), tables: "chosen", tableNames: "orders" });
    standIn.trouble = {
      operation: "Scan",
      times: 2,
      kind: "ProvisionedThroughputExceededException",
    };
    expect(await harness.pass()).toMatchObject({ finished: true, rows: 3 });
    // Two refusals, waited for 5 and 10 seconds; three requests in all.
    expect(waits.filter((ms) => ms === 5_000 || ms === 10_000)).toEqual([5_000, 10_000]);
    expect(standIn.count("Scan")).toBe(3);

    // Refused for longer than a sync waits in place: it stops, to go on after the wait.
    standIn.trouble = { operation: "Scan", times: 10, kind: "ThrottlingException" };
    const stopped = await harness.pass();
    expect(stopped).toMatchObject({ finished: false, stoppedBy: "throttled" });
    expect(standIn.count("Scan")).toBe(3 + 4);
  });

  it("reads a large table in segments at once, and goes on from each one's last page written", async () => {
    // About 18 MB: two segments at this ceiling.
    standIn.define("many", { partition: { name: "id", type: "S" } });
    standIn.put(
      "many",
      ...Array.from({ length: 9_000 }, (_, index) =>
        item({ id: `m${index}`, body: "z".repeat(2_000) }),
      ),
    );
    const harness = harnessFor({
      ...KEYS(),
      tables: "chosen",
      tableNames: "many",
      readCeiling: 2_000,
    });
    // Stopped once some pages are written; the next pass goes on.
    const stop = new AbortController();
    let batches = 0;
    const first = await harness.pass({
      signal: stop.signal,
      progress: () => {
        if (++batches === 3) stop.abort();
      },
    });
    expect(first).toMatchObject({ finished: false, stoppedBy: "stopped" });
    const itemsBefore = standIn.itemsSent;
    expect(await harness.pass()).toMatchObject({ finished: true });
    expect(await harness.query("SELECT count(*), count(DISTINCT id) FROM many")).toEqual([
      [9_000n, 9_000n],
    ]);
    expect(new Set(pages.map((page) => page.segment))).toEqual(new Set([0, 1]));
    // The second pass read what was left, not the pages already written.
    expect(standIn.itemsSent - itemsBefore).toBeLessThan(9_000);
  });

  it("signs in with the form's access key and nothing else, refusing an empty one", async () => {
    const saved = { ...process.env };
    process.env.AWS_ACCESS_KEY_ID = "AKIASERVERSOWN000001";
    process.env.AWS_SECRET_ACCESS_KEY = "the-server-s-own-secret";
    standIn.keys.set("AKIASERVERSOWN000001", "the-server-s-own-secret");
    try {
      const harness = harnessFor();
      await harness.pass();
      expect([...standIn.signers]).toEqual([STAND_IN_KEY.accessKeyId]);
      const requests = [...standIn.requests.values()].reduce((sum, each) => sum + each, 0);
      for (const empty of [
        { ...KEYS(), accessKeyId: "", secretAccessKey: "" },
        { ...KEYS(), secretAccessKey: "" },
        { ...KEYS(), accessKeyId: undefined, secretAccessKey: undefined, signIn: undefined },
      ] as FormValue[]) {
        expect(await testFails(empty)).toMatchObject({
          code: "invalid-request",
          message: "Fill in the access key ID and the secret access key.",
        });
      }
      // Refused before a request: the server's own credentials were never tried.
      expect([...standIn.requests.values()].reduce((sum, each) => sum + each, 0)).toBe(requests);
      expect([...standIn.signers]).toEqual([STAND_IN_KEY.accessKeyId]);
    } finally {
      process.env = saved;
    }
  });

  it("does not blame the service for a part of the AWS SDK that cannot be loaded", async () => {
    vi.doMock("@aws-sdk/credential-provider-env", () => {
      throw new Error("Cannot find module");
    });
    try {
      const failure = await testFails(
        { region: "eu-west-1", signIn: "server", tables: "all" },
        true,
      );
      expect(isNoviError(failure)).toBe(false);
    } finally {
      vi.doUnmock("@aws-sdk/credential-provider-env");
    }
  });

  it("signs in as the server only where the operator allows it, and assumes a role through STS", async () => {
    const saved = { ...process.env };
    process.env.AWS_ACCESS_KEY_ID = "AKIASERVERSOWN000001";
    process.env.AWS_SECRET_ACCESS_KEY = "the-server-s-own-secret";
    standIn.keys.set("AKIASERVERSOWN000001", "the-server-s-own-secret");
    try {
      // No endpoint: with the server's role, only DynamoDB's own (the stand-in, by the kind's option).
      const server: FormValue = { region: "eu-west-1", signIn: "server", tables: "all" };
      expect(await testFails(server)).toMatchObject({
        code: "invalid-request",
        message: expect.stringContaining("NOVI_SYNC_SERVER_CREDENTIALS"),
      });
      expect(standIn.signers.size).toBe(0);

      const own = harnessFor(server, true);
      await own.pass();
      expect([...standIn.signers]).toEqual(["AKIASERVERSOWN000001"]);

      standIn.signers.clear();
      const role = harnessFor(
        { ...server, roleArn: "arn:aws:iam::123456789012:role/novi-reader" },
        true,
      );
      await role.pass();
      expect(standIn.count("AssumeRole")).toBe(1);
      // STS was asked with the server's key; DynamoDB with the role's session.
      expect([...standIn.signers].map((key) => key.slice(0, 4)).sort()).toEqual(["AKIA", "ASIA"]);

      expect(
        await testFails(
          { ...server, roleArn: "arn:aws:iam::123456789012:role/partner", externalId: "wrong" },
          true,
        ),
      ).toMatchObject({
        code: "datasource-unavailable",
        message:
          "The server's role may not assume arn:aws:iam::123456789012:role/partner. Check the role's trust policy, and the external ID.",
      });
      const partner = harnessFor(
        { ...server, roleArn: "arn:aws:iam::123456789012:role/partner", externalId: "ext-4417" },
        true,
      );
      expect(await partner.pass()).toMatchObject({ finished: true });
    } finally {
      process.env = saved;
    }
  });

  it("names to the machinery each credential it holds that the form does not, so no kept text carries one", async () => {
    const saved = { ...process.env };
    process.env.AWS_ACCESS_KEY_ID = "AKIASERVERSOWN000001";
    process.env.AWS_SECRET_ACCESS_KEY = "the-server-s-own-secret";
    process.env.AWS_SESSION_TOKEN = "the-server-s-own-session-token";
    standIn.keys.set("AKIASERVERSOWN000001", "the-server-s-own-secret");
    standIn.roles.set("arn:aws:iam::123456789012:role/novi-reader", null);
    const named: string[] = [];
    const watched = (): SyncedContext => ({
      ...service(true),
      heldSecret: (value) => named.push(value),
    });
    try {
      const server: FormValue = { region: "eu-west-1", signIn: "server", tables: "all" };
      const own = new CopyHarness({
        folder: mkdtempSync(join(root, "held-own-")),
        kind: kind(),
        config: server,
        service: watched(),
      });
      expect(await own.pass()).toMatchObject({ finished: true });
      expect(new Set(named)).toEqual(
        new Set([
          "AKIASERVERSOWN000001",
          "the-server-s-own-secret",
          "the-server-s-own-session-token",
        ]),
      );

      named.length = 0;
      const role = new CopyHarness({
        folder: mkdtempSync(join(root, "held-role-")),
        kind: kind(),
        config: { ...server, roleArn: "arn:aws:iam::123456789012:role/novi-reader" },
        service: watched(),
      });
      expect(await role.pass()).toMatchObject({ finished: true });
      const sessions = [...standIn.sessions.entries()];
      expect(sessions).toHaveLength(1);
      const [keyId, session] = sessions[0] ?? ["", undefined];
      expect(keyId).toMatch(/^ASIA/);
      // The server's own, which signed the request to STS, and the role's session, which signed DynamoDB's.
      expect(new Set(named)).toEqual(
        new Set([
          "AKIASERVERSOWN000001",
          "the-server-s-own-secret",
          "the-server-s-own-session-token",
          keyId,
          session?.secret,
          session?.token,
        ]),
      );

      // The form's own key is a secret of the form already: nothing more is named.
      named.length = 0;
      await new CopyHarness({
        folder: mkdtempSync(join(root, "held-keys-")),
        kind: kind(),
        config: KEYS(),
        service: watched(),
      }).pass();
      expect(standIn.signers.has(STAND_IN_KEY.accessKeyId)).toBe(true);
      expect(named).toEqual([]);
    } finally {
      process.env = saved;
    }
  });

  it("reaches no metadata address or private network by its endpoint, and takes only a role's ARN", async () => {
    for (const endpoint of [
      "http://169.254.169.254",
      "https://169.254.170.2",
      "https://[fd00:ec2::254]",
      "https://10.0.0.5",
    ]) {
      expect(await testFails({ ...KEYS(), endpoint })).toMatchObject({ code: "forbidden" });
    }
    expect(
      await testFails({ ...KEYS(), endpoint: "https://dynamodb.example.com/path?x=1" }),
    ).toMatchObject({
      code: "invalid-request",
      details: { field: "endpoint" },
    });
    for (const roleArn of [
      "http://169.254.169.254/latest/meta-data",
      "arn:aws:iam::1:role/x",
      "arn:aws:s3:::bucket",
    ]) {
      expect(
        await testFails(
          { region: "eu-west-1", signIn: "server", roleArn, endpoint: standIn.origin },
          true,
        ),
      ).toMatchObject({ code: "invalid-request", details: { field: "roleArn" } });
    }
    expect(standIn.requests.size).toBe(0);
    expect(refused).toEqual([]);
  });

  it("with the server's role, sends its requests only to DynamoDB's own endpoints in the region", async () => {
    const server = (endpoint: string, region = "eu-west-1"): FormValue => ({
      region,
      signIn: "server",
      tables: "all",
      endpoint,
    });
    // Where the operator has not allowed the server's role, that is what the form is told first.
    expect(await testFails(server(standIn.origin))).toMatchObject({
      code: "invalid-request",
      message: expect.stringContaining("NOVI_SYNC_SERVER_CREDENTIALS"),
      details: { field: "signIn" },
    });
    for (const endpoint of [
      "https://dynamodb.eu-west-1.amazonaws.com.evil.example",
      "https://dynamodb.eu-west-1.amazonaws.com.",
      "https://dynamodb.eu-west-1.amazonaws.com:8443",
      "http://dynamodb.eu-west-1.amazonaws.com",
      "https://3627733336",
      "https://52.94.0.1",
      "https://evildynamodb.eu-west-1.amazonaws.com",
      "https://dynamodb.us-east-1.amazonaws.com",
      "https://dynamodb.eu-west-1.amazonaws.com.cn",
      "https://s3.eu-west-1.amazonaws.com",
      "https://x.dynamodb.eu-west-1.amazonaws.com",
      "https://vpce-1a2b.dynamodb.eu-west-1.vpce.amazonaws.com.evil.example",
      "https://vpce_1a2b.dynamodb.eu-west-1.vpce.amazonaws.com",
      standIn.origin,
    ]) {
      expect(await testFails(server(endpoint), true), endpoint).toMatchObject({
        code: "invalid-request",
        message: expect.stringContaining(
          "the endpoint must be DynamoDB's own in eu-west-1: https://dynamodb.eu-west-1.amazonaws.com,",
        ),
        details: { field: "endpoint" },
      });
    }
    // A region Novi knows no domain of has no endpoint the server's role may use.
    expect(
      await testFails(server("https://dynamodb.us-iso-east-1.c2s.ic.gov", "us-iso-east-1"), true),
    ).toMatchObject({
      message:
        "With this server's AWS role, Novi sends requests only to DynamoDB's own endpoints, and knows none in us-iso-east-1. Sign in with an access key.",
      details: { field: "endpoint" },
    });
    expect(standIn.requests.size).toBe(0);
    expect(refused).toEqual([]);
  });

  it("refuses a region whose endpoints it does not know unless the endpoint is set", async () => {
    for (const region of ["us-iso-east-1", "eusc-de-east-1", "us-isob-east-1"]) {
      const form: FormValue = { ...KEYS(), region, endpoint: "" };
      expect(
        await amazonDynamoDb({ ...options(), dynamoEndpoint: undefined })
          .connect(form, service())
          .catch((error: unknown) => error),
      ).toMatchObject({
        code: "invalid-request",
        message: `Novi knows DynamoDB's address in AWS's commercial, GovCloud, and China regions. For ${region}, set the endpoint, under Advanced options.`,
        details: { field: "region" },
      });
    }
  });

  it("says plainly what is wrong with the key, the permissions, the tables, or the region", async () => {
    expect(await testFails({ ...KEYS(), accessKeyId: "AKIAUNKNOWN000000001" })).toMatchObject({
      message:
        "AWS did not recognize the access key. Check the access key ID, and that the key is active.",
    });
    expect(await testFails({ ...KEYS(), secretAccessKey: "not-the-secret" })).toMatchObject({
      message: "AWS refused the request's signature. Check the secret access key.",
    });
    standIn.denied.add("ListTables");
    expect(await testFails(KEYS())).toMatchObject({
      message:
        "The account may not list the tables in eu-west-1 (dynamodb:ListTables). Give it dynamodb:ListTables, dynamodb:DescribeTable, and dynamodb:Scan.",
    });
    standIn.denied.clear();
    // A table named in the form that cannot be described is a setting to correct, on its field.
    const misnamed = {
      code: "invalid-request",
      message:
        "Novi cannot describe the table missing in eu-west-1: there is none by that name, or the account may not describe it. Check the name as DynamoDB spells it (capitals count), the region, and that the account has dynamodb:DescribeTable on it.",
      details: { field: "tableNames" },
    };
    expect(
      await testFails({ ...KEYS(), tables: "chosen", tableNames: "orders\nmissing" }),
    ).toMatchObject(misnamed);
    standIn.denied.add("DescribeTable");
    expect(await testFails({ ...KEYS(), tables: "chosen", tableNames: "missing" })).toMatchObject(
      misnamed,
    );
    // Every table, as listed: a table the account may not describe is a permission to give.
    expect(await testFails(KEYS())).toMatchObject({
      code: "datasource-unavailable",
      message:
        "The account may not read orders in eu-west-1 (dynamodb:DescribeTable). Give it dynamodb:ListTables, dynamodb:DescribeTable, and dynamodb:Scan.",
    });
    standIn.denied.clear();
    expect(await testFails({ ...KEYS(), splits: "orders: customer" })).toMatchObject({
      message: "orders cannot be split by customer, which is part of its key.",
    });
    expect(await testFails({ ...KEYS(), splits: "elsewhere: type" })).toMatchObject({
      message: "elsewhere is split, but it is not one of the tables Novi reads.",
    });
    expect(await testFails({ ...KEYS(), region: "Ireland" })).toMatchObject({
      details: { field: "region" },
    });
    standIn.denied.add("Scan");
    await expect(harnessFor().pass()).rejects.toThrow(
      "The account may not read orders in eu-west-1 (dynamodb:Scan). Give it dynamodb:ListTables, dynamodb:DescribeTable, and dynamodb:Scan.",
    );
  });

  it("refuses a page of more items than it asked for, and a page that leads back where it began", async () => {
    standIn.define("many", { partition: { name: "id", type: "S" } });
    standIn.put(
      "many",
      ...Array.from({ length: 300 }, (_, index) =>
        item({ id: `m${index}`, body: "z".repeat(1_000) }),
      ),
    );
    const config = { ...KEYS(), tables: "chosen", tableNames: "many", readCeiling: 20 };
    standIn.trouble = { operation: "Scan", times: 1, kind: "too-many-items" };
    await expect(harnessFor(config).pass()).rejects.toThrow(
      /items of many in one page, more than the \d+ Novi asked for/,
    );
    standIn.trouble = { operation: "Scan", times: 2, kind: "loop" };
    await expect(harnessFor(config).pass()).rejects.toThrow(
      /led the scan of many back to the page it was on/,
    );
  });

  it("keeps credentials out of what the copy depends on", () => {
    const dynamodb = kind();
    expect(() => checkScope(dynamodb)).not.toThrow();
    const base = KEYS();
    const scope = (config: FormValue) => JSON.stringify(dynamodb.scope(config));
    expect(scope({ ...base, accessKeyId: "AKIAOTHER00000000001", secretAccessKey: "other" })).toBe(
      scope(base),
    );
    expect(scope({ ...base, signIn: "server", roleArn: "arn:aws:iam::123456789012:role/x" })).toBe(
      scope(base),
    );
    expect(scope({ ...base, readCeiling: 5 })).toBe(scope(base));
    expect(scope({ ...base, region: "us-east-1" })).not.toBe(scope(base));
    expect(scope({ ...base, splits: "orders: kind" })).not.toBe(scope(base));
  });
});

describe("DynamoDB's numbers and values", () => {
  it("are read exactly, whatever the exponent", () => {
    expect(plainNumber("1E+3")).toEqual({ plain: "1000", whole: 4, scale: 0 });
    expect(plainNumber("-0.00100")).toEqual({ plain: "-0.001", whole: 0, scale: 3 });
    expect(plainNumber("1.5e-3")).toEqual({ plain: "0.0015", whole: 0, scale: 4 });
    expect(plainNumber("12345678901234567890123456789012345678")?.whole).toBe(38);
    expect(plainNumber("-0")).toEqual({ plain: "0", whole: 0, scale: 0 });
    expect(plainNumber("9.9999999999999999999999999999999999999E+125")?.whole).toBe(126);
    expect(plainNumber("12abc")).toBeNull();
  });

  it("type a column from every value seen, and write lists and maps as JSON with every digit", () => {
    const columns = new ItemColumns(new Map([["id", "S"]]));
    const first = columns.read([
      { id: { S: "a" }, n: { N: "5" }, m: { M: { x: { N: "123456789012345678901234567890" } } } },
    ]);
    expect(first.columns).toEqual([
      { name: "id", type: "text" },
      { name: "n", type: "integer" },
      { name: "m", type: "json" },
    ]);
    expect(first.rows).toEqual([{ id: "a", n: "5", m: '{"x":123456789012345678901234567890}' }]);
    // A fraction widens the column; a boolean beside a number makes it text, each value as it reads.
    expect(columns.read([{ id: { S: "b" }, n: { N: "2.25" } }]).columns).toEqual([
      { name: "n", type: "decimal", scale: 2 },
    ]);
    const mixed = columns.read([{ id: { S: "c" }, n: { BOOL: true } }]);
    expect(mixed.columns).toEqual([
      {
        name: "n",
        type: "text",
        description:
          "Items hold numbers and true or false here, so it is kept as text, each value as it reads.",
      },
    ]);
    expect(mixed.rows).toEqual([{ id: "c", n: "true" }]);
    expect(jsonOf({ L: [{ NULL: true }, { B: new Uint8Array(4) }, { NS: ["1", "-2.5"] }] })).toBe(
      '[null,"<4 bytes>",[1,-2.5]]',
    );
  });
});

describe("DynamoDB's own endpoints", () => {
  it("are the forms AWS documents, in the region and its partition's domain", () => {
    const own = (url: string, region = "eu-west-1") => isDynamoEndpoint(new URL(url), region);
    // From the SDK's endpoint rules, and "AWS PrivateLink for Amazon DynamoDB".
    expect(own("https://dynamodb.eu-west-1.amazonaws.com")).toBe(true);
    expect(own("https://dynamodb.eu-west-1.amazonaws.com/")).toBe(true);
    expect(own("https://dynamodb.eu-west-1.amazonaws.com:443")).toBe(true);
    // The URL parser writes a host in lower case: the same host, not a look-alike.
    expect(own("https://DynamoDB.EU-WEST-1.AmazonAWS.com")).toBe(true);
    expect(own("https://dynamodb-fips.us-gov-west-1.amazonaws.com", "us-gov-west-1")).toBe(true);
    expect(own("https://123456789012.ddb.eu-west-1.amazonaws.com")).toBe(true);
    expect(own("https://vpce-0a1b2c3d4e5f-6g7h8i9j.dynamodb.eu-west-1.vpce.amazonaws.com")).toBe(
      true,
    );
    expect(
      own("https://vpce-0a1b2c3d4e5f-6g7h8i9j-eu-west-1a.dynamodb.eu-west-1.vpce.amazonaws.com"),
    ).toBe(true);
    expect(own("https://dynamodb.cn-north-1.amazonaws.com.cn", "cn-north-1")).toBe(true);

    expect(own("https://dynamodb.cn-north-1.amazonaws.com", "cn-north-1")).toBe(false);
    expect(own("https://1234567890123.ddb.eu-west-1.amazonaws.com")).toBe(false);
    expect(own("https://123456789012.ddb.x.eu-west-1.amazonaws.com")).toBe(false);
    expect(own("https://dynamodb.eu-west-1.amazonaws.com", "us-iso-east-1")).toBe(false);
    expect(own("https://dynamodb.eu-west-1.amazonaws.com.", "eu-west-1")).toBe(false);
    expect(own("https://[::1]")).toBe(false);
  });
});

describe("AWS's errors", () => {
  const refusal = (name: string) =>
    awsError(
      Object.assign(new Error("the service's words"), { name, $metadata: { httpStatusCode: 400 } }),
      {
        region: "eu-west-1",
        action: "scan",
        table: "orders",
      },
    ).message;

  it("keep the service's error name only in the shape AWS writes one", () => {
    expect(refusal("ValidationException")).toBe(
      "DynamoDB refused Novi's request for orders (ValidationException, 400).",
    );
    expect(refusal(`A${"b".repeat(63)}`)).toContain(`A${"b".repeat(63)}, 400`);
    for (const name of [
      `A${"b".repeat(64)}`,
      "x".repeat(1_000_000),
      "<img src=x onerror=alert(1)>",
      "Validation Exception",
      "Exception\nAKIASECRET",
      "1Exception",
      "",
    ]) {
      expect(refusal(name)).toBe("DynamoDB refused Novi's request for orders (400).");
    }
  });
});

it("offers filtered table names from later pages with a split still unfinished", async () => {
  for (let index = 0; index < 105; index++)
    standIn.define(`A${String(index).padStart(3, "0")}`, { partition: { name: "id", type: "S" } });
  const list = kind().listChoices;
  if (!list) throw new Error("No tables list");
  const ask = (search: string) =>
    list({ ...KEYS(), tables: "chosen", splits: "orders:" }, service(), {
      list: "tables",
      search,
      limit: 2,
      signal: AbortSignal.timeout(10_000),
      heldSecret: () => {},
    });
  expect(await ask("")).toEqual({ choices: ["A000", "A001"], more: 104 });
  expect(await ask("RDE")).toEqual({ choices: ["orders"], more: 0 });
});
