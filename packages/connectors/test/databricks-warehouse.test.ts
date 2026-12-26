import type { LookupFunction } from "node:net";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  openTestSchema,
  readTestWarehouse,
  type TestSchemaOptions,
} from "../../../scripts/databricks-test-warehouse.ts";
import { DatabricksStandin, TOKEN, WAREHOUSE, WORKSPACE } from "./support/databricks-standin.ts";

/**
 * What the live suites do to somebody's workspace, held on the stand-in:
 * whoever runs them must not lose a schema they did not make.
 */

const standin = new DatabricksStandin();

beforeAll(async () => {
  await standin.start();
});
beforeEach(() => {
  standin.reset();
  standin.answer = () => ({ columns: [], rows: [] });
});
afterEach(() => expect(standin.broken).toEqual([]));
afterAll(() => standin.stop());

const address = (catalog = "main", protocol = "https") =>
  `${protocol}://token:${TOKEN}@${WORKSPACE}:${standin.port}/${WAREHOUSE}?catalog=${encodeURIComponent(catalog)}`;
const lookup: LookupFunction = (_, options, done) => {
  if (options.all)
    (done as (...found: unknown[]) => void)(null, [{ address: "127.0.0.1", family: 4 }]);
  else done(null, "127.0.0.1", 4);
};
const open = (catalog?: string, options: TestSchemaOptions = {}) =>
  openTestSchema(address(catalog), { ca: standin.certificate.cert, lookup, ...options });
const sent = () => standin.statements.map(({ text }) => text);

it("makes a schema nobody else has, drops nothing before it, and only that one after", async () => {
  const [one, other] = await Promise.all([open(), open()]);
  // Two runs at once, of one process here, share no name.
  expect(one?.name).toMatch(/^main\.novi_test_[0-9a-f]{16}$/);
  expect(other?.name).not.toBe(one?.name);
  expect(sent().filter((text) => !text.startsWith("CREATE SCHEMA `main`.`novi_test_"))).toEqual([]);
  await one?.drop();
  await one?.drop();
  expect(sent().slice(2)).toEqual([`DROP SCHEMA ${one?.quoted} CASCADE`]);
});

it("drops nothing where the schema was not made", async () => {
  standin.answer = () => ({
    fails: { code: "BAD_REQUEST", message: "[SCHEMA_ALREADY_EXISTS]", sqlState: "42P06" },
  });
  await expect(open("main", { schema: "sales" })).rejects.toThrow(
    /was not made.*nothing was dropped/,
  );
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toMatch(/^CREATE SCHEMA `main`\.`sales`/);
});

it("drops the one it made where filling it fails, and says why it failed", async () => {
  standin.answer = ({ text }) =>
    text.startsWith("CREATE TABLE")
      ? { fails: { code: "BAD_REQUEST", message: "No such type." } }
      : { columns: [], rows: [] };
  const work = open("main", {
    prepare: async ({ quoted, run }) => {
      await run(`CREATE TABLE ${quoted}.t (a NOTHING)`);
    },
  });
  await expect(work).rejects.toThrow("No such type.");
  const [made, , dropped] = sent();
  expect(dropped).toBe(`DROP SCHEMA ${/`main`\.`\w+`/.exec(made ?? "")?.[0]} CASCADE`);
});

it("quotes every part of a name", async () => {
  for (const [catalog, quoted] of [
    ["sales-prod", "`sales-prod`"],
    ["a`; DROP CATALOG main; --", "`a``; DROP CATALOG main; --`"],
  ] as const) {
    const schema = await open(catalog);
    await schema.drop();
    expect(schema.quoted.startsWith(`${quoted}.\`novi_test_`)).toBe(true);
    expect(
      sent()
        .splice(0)
        .every((text) => text.includes(schema.quoted)),
    ).toBe(true);
    standin.reset();
    standin.answer = () => ({ columns: [], rows: [] });
  }
});

it("sends its token over TLS alone, to the address given alone", async () => {
  for (const wrong of [
    address("main", "http"),
    address().replace(TOKEN, ""),
    address().replace(`/${WAREHOUSE}`, "/"),
    address().replace("catalog=main", "catalog="),
    "not an address",
  ]) {
    expect(() => readTestWarehouse(wrong), wrong).toThrow(/^NOVI_TEST_DATABRICKS_URL /);
    await expect(openTestSchema(wrong)).rejects.not.toThrow(TOKEN);
  }
  expect(standin.requests).toEqual([]);
  standin.interfere = () => ({
    status: 307,
    headers: { Location: `https://127.0.0.1:${standin.storagePort}/` },
  });
  await expect(open()).rejects.toMatchObject({ cause: { message: "Databricks answered 307." } });
  expect(standin.requests).toEqual(["POST /api/2.0/sql/statements"]);
});

it("keeps its token out of every failure, whatever repeats it", async () => {
  const echo = `Bad ${TOKEN}, ${TOKEN.toUpperCase()}`;
  const said = async (work: Promise<unknown>): Promise<string> => {
    const error = await work.then(
      () => new Error("It did not fail."),
      (error: unknown) => error,
    );
    const all = `${inspect(error, { depth: null, showHidden: true })}${(error as Error).stack}`;
    expect(all.toLowerCase()).not.toContain(TOKEN.toLowerCase());
    return all;
  };
  const fails = { code: TOKEN, sqlState: TOKEN, message: echo };
  // The schema's own statement, one that fills it, and the drop after that as well.
  standin.answer = () => ({ fails });
  expect(await said(open())).toMatch(/was not made[\s\S]*Bad \[hidden\], \[hidden\]/);
  for (const dropped of [true, false]) {
    standin.answer = ({ text }) =>
      text.startsWith("CREATE TABLE") || (!dropped && text.startsWith("DROP"))
        ? { fails }
        : { columns: [], rows: [] };
    const work = open("main", {
      prepare: async ({ quoted, run }) => {
        await run(`CREATE TABLE ${quoted}.t (a INT)`);
      },
    });
    expect(await said(work)).toMatch(/Bad \[hidden\], \[hidden\]/);
  }
  // What is no JSON, a state there is none of, and a refusal.
  standin.answer = () => ({ columns: [], rows: [] });
  for (const found of [
    { status: 200, body: `${TOKEN} is not JSON` },
    { status: 200, body: { statement_id: TOKEN.repeat(9), status: { state: TOKEN } } },
    { status: 200, body: { statement_id: "01ef", status: { state: TOKEN } } },
    { status: 400, headers: { "X-Echo": TOKEN }, body: { error_code: TOKEN, message: echo } },
  ]) {
    standin.interfere = () => found;
    await said(open());
  }
});

it("keeps a token out of the failure's SQLSTATE, which one may be, or be part of", async () => {
  const failed = (sqlState: string, message: string) => ({
    status: 200,
    body: {
      statement_id: "01ef",
      status: { state: "FAILED", sql_state: sqlState, error: { message } },
    },
  });
  const sqlState = async (token: string, state: string) => {
    standin.interfere = () => failed(state, `Bad ${token}`);
    const error = await openTestSchema(address().replace(TOKEN, token), {
      ca: standin.certificate.cert,
      lookup,
    }).then(
      () => new Error("It did not fail."),
      (error: unknown) => error as Error,
    );
    expect(inspect(error, { depth: null, showHidden: true })).not.toMatch(new RegExp(token, "i"));
    expect(error.cause).toMatchObject({ message: "Bad [hidden]" });
    return (error.cause as { sqlState?: string }).sqlState;
  };
  for (const [token, state] of [
    ["QX731", "QX731"],
    ["qx731", "QX731"],
    ["Q7Z", "4Q7Z2"],
  ] as const) {
    expect(await sqlState(token, state)).toBeUndefined();
  }
  expect(await sqlState("QX731", "42P06")).toBe("42P06");
});

it("ends every request, whatever does not come", async () => {
  standin.interfere = () => ({ hold: "body" });
  const from = Date.now();
  await expect(open("main", { requestMs: 200 })).rejects.toMatchObject({
    cause: { message: expect.stringMatching(/did not answer within 200 ms/) },
  });
  expect(Date.now() - from).toBeLessThan(5000);
  await expect.poll(() => standin.open).toBe(0);
});
