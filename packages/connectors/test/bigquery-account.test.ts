import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  datasetName,
  openAccount,
  type TestAccount,
  type TestAccountOptions,
} from "../../../scripts/bigquery-test-account.ts";
import { BigqueryStandIn } from "../../../scripts/bigquery-test-service.ts";

/**
 * The client the live tests of BigQuery work through
 * (`scripts/bigquery-test-account.ts`), on the stand-in: it makes and drops
 * datasets in somebody's project, so what it may drop is tested before it
 * has one.
 */

let service: BigqueryStandIn;
let asked: string[];
const opened: TestAccount[] = [];

beforeEach(async () => {
  asked = [];
  service = await new BigqueryStandIn().start();
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((account) => account.close()));
  await service.stop();
});

function open(more: Partial<TestAccountOptions> = {}): TestAccount {
  const account = openAccount({
    key: service.key(),
    location: "US",
    standIn: {
      port: service.port,
      lookup: async (host) => {
        asked.push(host);
        return [{ address: "127.0.0.1", family: 4 }];
      },
    },
    ...more,
  });
  opened.push(account);
  return account;
}

const datasets = () => Object.keys(service.projects["novi-test"] ?? {});

describe("a dataset of the live tests", () => {
  it("has a name no other run has", () => {
    const names = Array.from({ length: 100 }, datasetName);
    expect(new Set(names).size).toBe(100);
    for (const name of names) expect(name).toMatch(/^novi_test_[0-9a-f]{32}$/);
    // Nothing of this process or this machine is in it, which another could share.
    expect(names.some((name) => name.includes(`_${process.pid}`))).toBe(false);
  });

  it("is dropped by the account that made it, and no other is", async () => {
    service.projects["novi-test"] = { sales: { tables: {} }, novi_test_other: { tables: {} } };
    const [one, other] = [open(), open()];
    await one.inDataset("novi_test_one", async () => undefined);
    await other.inDataset("novi_test_two", async () => undefined);
    expect(datasets()).toEqual(["sales", "novi_test_other", "novi_test_one", "novi_test_two"]);
    await one.close();
    expect(datasets()).toEqual(["sales", "novi_test_other", "novi_test_two"]);
    await other.close();
    expect(datasets()).toEqual(["sales", "novi_test_other"]);
  });

  it("is never one that was there", async () => {
    service.projects["novi-test"] = { novi_test_one: { tables: {} } };
    const account = open();
    await expect(account.inDataset("novi_test_one", async () => undefined)).rejects.toMatchObject({
      reason: "duplicate",
    });
    await account.close();
    expect(datasets()).toEqual(["novi_test_one"]);
    expect(service.seen.some((seen) => seen.body.includes("DROP"))).toBe(false);
  });

  it("is dropped too where what was to be made in it fails", async () => {
    const account = open();
    const setUp = account.inDataset("novi_test_one", async () => {
      expect(datasets()).toEqual(["novi_test_one"]);
      await account.run("CREATE TABLE nothing the stand-in knows");
    });
    await expect(setUp).rejects.toMatchObject({ reason: "invalidQuery" });
    expect(datasets()).toEqual([]);
    await account.close();
    expect(service.seen.filter((seen) => seen.body.includes("DROP"))).toHaveLength(1);
  });
});

describe("the live tests' statements", () => {
  it("may each bill a gigabyte at most, the ones that make the tables too", async () => {
    const account = open();
    service.answers("SELECT 1", { schema: [{ name: "n", type: "INT64" }], rows: [["1"]] });
    await account.inDataset("novi_test_one", async () => {
      await account.run("SELECT 1");
    });
    await account.close();
    const sent = service.to(/^POST .*\/queries$/).map((seen) => JSON.parse(seen.body));
    expect(sent.map((body) => body.maximumBytesBilled)).toEqual(Array(3).fill(String(2 ** 30)));
    expect(sent.map((body) => body.location)).toEqual(Array(3).fill("US"));
  });

  it("go where the driver's go, whatever the key says, and follow nobody elsewhere", async () => {
    service.answers("SELECT 1", { schema: [{ name: "n", type: "INT64" }], rows: [["1"]] });
    const key = service.key({ token_uri: "https://storage.googleapis.com/elsewhere" });
    await open({ key }).run("SELECT 1");
    expect(new Set(asked)).toEqual(new Set(["oauth2.googleapis.com", "bigquery.googleapis.com"]));
    for (const host of ["oauth2.googleapis.com", "bigquery.googleapis.com"]) {
      service.next((seen) => seen.host === host, {
        status: 307,
        headers: { location: "https://elsewhere.example.com/" },
      });
      await expect(open().run("SELECT 1")).rejects.toThrow(/does not follow/);
    }
    expect(asked).not.toContain("elsewhere.example.com");
  });

  it("send and read values as the driver does", async () => {
    const account = open();
    service.answers("SELECT @p1, @p2", {
      schema: [
        { name: "a", type: "INTEGER" },
        { name: "at", type: "TIMESTAMP" },
        { name: "tags", type: "STRING", mode: "REPEATED" },
      ],
      rows: Array.from({ length: 1500 }, () => ["9223372036854775807", "-1", [{ v: "x" }]]),
    });
    const { names, rows } = await account.run(
      "SELECT @p1, @p2",
      ["9223372036854775807", "9223372036854775808"],
      ["exact", "exact"],
    );
    expect(names).toEqual(["a", "at", "tags"]);
    expect(rows).toHaveLength(1500);
    expect(rows[0]).toEqual(["9223372036854775807", -1, '["x"]']);
    const [sent] = service.to(/^POST .*\/queries$/);
    const types = JSON.parse(sent?.body ?? "{}").queryParameters.map(
      (each: { parameterType: { type: string } }) => each.parameterType.type,
    );
    expect(types).toEqual(["INT64", "NUMERIC"]);
  });
});
