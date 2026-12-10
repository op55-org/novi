import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FormValue } from "@novi/core";
import { afterAll, describe, expect, it } from "vitest";
import { amazonDynamoDb, createConnectContext, createServiceFetch } from "../src/index.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { closeNetwork, refused, throughFetch } from "./support/no-network.ts";

/**
 * Amazon DynamoDB against a real table: skipped unless
 * `NOVI_TEST_DYNAMODB_REGION` and `NOVI_TEST_DYNAMODB_TABLE` are set. It
 * signs in as "this server's AWS role" with the credentials the SDK finds
 * in the environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and
 * `AWS_SESSION_TOKEN` for temporary ones), splits the table by
 * `NOVI_TEST_DYNAMODB_SPLIT` when that names an attribute, and reads at
 * `NOVI_TEST_DYNAMODB_CEILING` read units a second when that is set. It
 * only lists, describes, and scans. See docs/running.md, "Trying it
 * against a table".
 */

const region = process.env.NOVI_TEST_DYNAMODB_REGION ?? "";
const table = process.env.NOVI_TEST_DYNAMODB_TABLE ?? "";
const split = process.env.NOVI_TEST_DYNAMODB_SPLIT ?? "";
const ceiling = Number(process.env.NOVI_TEST_DYNAMODB_CEILING ?? "");
const live = region !== "" && table !== "";

// The SDK reaches AWS only through the service fetch; its credentials come from the environment.
afterAll(closeNetwork());

const root = live ? mkdtempSync(join(tmpdir(), "novi-dynamodb-live-")) : "";
afterAll(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!live)("Amazon DynamoDB, live", () => {
  it("says what a sync will read, copies the table, goes on after a stop, and syncs it again", async () => {
    let requests = 0;
    let units = 0;
    const service = throughFetch({
      fetch: createServiceFetch(createConnectContext(), { onRequest: () => requests++ }),
      serverCredentials: true,
    });
    const config: FormValue = {
      region,
      signIn: "server",
      tables: "chosen",
      tableNames: table,
      ...(split === "" ? {} : { splits: `${table}: ${split}` }),
      ...(Number.isFinite(ceiling) && ceiling > 0 ? { readCeiling: ceiling } : {}),
    };
    const kind = amazonDynamoDb({ onPage: (page) => (units += page.units) });
    const connection = await kind.connect(config, service);
    const tested = await connection.test(AbortSignal.timeout(60_000));
    console.log(`Before the first sync: ${tested.version}`);
    expect(tested.version).toMatch(/A sync reads about .* read units/);
    await connection.close();

    const harness = new CopyHarness({ folder: root, kind, config, service });
    const measure = async (label: string, stopAfter?: number) => {
      requests = 0;
      units = 0;
      const stop = new AbortController();
      let batches = 0;
      const started = performance.now();
      const end = await harness.pass({
        signal: stop.signal,
        progress: () => {
          if (stopAfter !== undefined && ++batches === stopAfter) stop.abort();
        },
      });
      const seconds = (performance.now() - started) / 1000;
      const bytes = harness.published ? statSync(harness.published.file).size : 0;
      console.log(
        `${label}: ${seconds.toFixed(1)} s, ${requests} requests, ${units} read units as DynamoDB counted them, ${end.rows} rows written, ${end.finished ? `copy ${(bytes / 1e6).toFixed(1)} MB` : `stopped (${end.finished === false ? end.stoppedBy : ""})`}`,
      );
      return end;
    };
    // Stopped after its second page, then gone on with from there.
    const stopped = await measure("First sync, stopped", 2);
    if (!stopped.finished) {
      expect(await measure("First sync, gone on with")).toMatchObject({ finished: true });
    }
    await measure("Second sync");

    for (const copied of harness.published?.declaration.tables ?? []) {
      const name = `"${copied.name.replaceAll('"', '""')}"`;
      const rows = Number(await harness.value(`SELECT count(*) FROM ${name}`));
      const keys = Number(
        await harness.value(
          `SELECT count(*) FROM (SELECT DISTINCT ${copied.key.map((key) => `"${key.replaceAll('"', '""')}"`).join(", ")} FROM ${name})`,
        ),
      );
      console.log(`  ${copied.name}: ${rows} rows`);
      for (const column of copied.columns) {
        console.log(
          `    ${column.label ?? column.name}: ${column.type}${column.scale ? ` (${column.scale})` : ""}${column.description ? `: ${column.description}` : ""}`,
        );
      }
      // The key identifies a row, as DynamoDB's does an item.
      expect(keys).toBe(rows);
    }
    expect(refused).toEqual([]);
  }, 7_200_000);
});
