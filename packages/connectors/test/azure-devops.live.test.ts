import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FormValue } from "@novi/core";
import { afterAll, describe, expect, it } from "vitest";
import { azureDevOpsBoards, createConnectContext, createServiceFetch } from "../src/index.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { closeNetwork, throughFetch } from "./support/no-network.ts";

/**
 * Azure DevOps Boards against a real organization: skipped unless
 * `NOVI_TEST_AZURE_DEVOPS_ORG` and `NOVI_TEST_AZURE_DEVOPS_TOKEN` (a
 * personal access token with Analytics (Read)) are set, and limited to
 * `NOVI_TEST_AZURE_DEVOPS_PROJECTS` (one per line or by commas) when that
 * is. It only reads. See docs/running.md, "Trying it against an
 * organization".
 */

const organization = process.env.NOVI_TEST_AZURE_DEVOPS_ORG ?? "";
const token = process.env.NOVI_TEST_AZURE_DEVOPS_TOKEN ?? "";
const projects = process.env.NOVI_TEST_AZURE_DEVOPS_PROJECTS ?? "";
const live = organization !== "" && token !== "";

afterAll(closeNetwork());

const root = live ? mkdtempSync(join(tmpdir(), "novi-ado-live-")) : "";
afterAll(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!live)("Azure DevOps Boards, live", () => {
  it("signs in, copies every table, then syncs only what changed", async () => {
    let requests = 0;
    const service = throughFetch({
      fetch: createServiceFetch(createConnectContext(), { onRequest: () => requests++ }),
    });
    const config: FormValue = {
      organization,
      signIn: "pat",
      token,
      ...(projects === "" ? {} : { projects: "chosen", projectNames: projects }),
    };
    const kind = azureDevOpsBoards();
    const connection = await kind.connect(config, service);
    expect(await connection.test(AbortSignal.timeout(60_000))).toMatchObject({
      version: expect.stringContaining("Analytics"),
    });
    await connection.close();

    const harness = new CopyHarness({ folder: root, kind, config, service });
    const measure = async (label: string) => {
      requests = 0;
      const started = performance.now();
      const end = await harness.pass();
      const seconds = (performance.now() - started) / 1000;
      expect(end).toMatchObject({ finished: true });
      const bytes = harness.published ? statSync(harness.published.file).size : 0;
      console.log(
        `${label}: ${seconds.toFixed(1)} s, ${requests} requests, ${end.rows} rows written, copy ${(bytes / 1e6).toFixed(1)} MB`,
      );
    };
    await measure("First sync");
    await measure("Sync of changes");

    const count = async (table: string) =>
      Number(await harness.value(`SELECT count(*) FROM ${table}`));
    const tables = harness.published?.declaration.tables.map((table) => table.name) ?? [];
    for (const table of tables) console.log(`  ${table}: ${await count(table)} rows`);
    expect(tables).toEqual(
      expect.arrayContaining(["work_items", "work_item_revisions", "projects"]),
    );
    // Keys are keys; every work item has its revisions; times are instants.
    expect(await count("work_items")).toBeGreaterThan(0);
    expect(
      Number(await harness.value("SELECT count(*) - count(DISTINCT id) FROM work_items")),
    ).toBe(0);
    expect(
      Number(
        await harness.value(
          "SELECT count(*) FROM work_items w WHERE NOT EXISTS (SELECT 1 FROM work_item_revisions r WHERE r.work_item_id = w.id)",
        ),
      ),
    ).toBe(0);
    expect(
      Number(await harness.value("SELECT count(*) FROM work_items WHERE changed_date IS NULL")),
    ).toBe(0);
    expect(
      Number(
        await harness.value(
          "SELECT count(*) FROM work_items WHERE project IS NULL OR area_path IS NULL",
        ),
      ),
    ).toBe(0);
  }, 3_600_000);
});
