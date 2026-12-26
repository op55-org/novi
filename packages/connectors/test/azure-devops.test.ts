import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FormValue } from "@novi/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  azureDevOpsBoards,
  createConnectContext,
  createServiceFetch,
  type SyncedContext,
} from "../src/index.ts";
import { AnalyticsStandIn, Organization } from "./support/analytics-standin.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { closeNetwork, throughFetch } from "./support/no-network.ts";

// Its many copies are written and read within this process (`support/hosts-within.ts`).
vi.mock("node:child_process", async (original) =>
  (await import("./support/hosts-within.ts")).withHostsWithin(await original()),
);

/**
 * Azure DevOps Boards against a stand-in for Analytics serving the
 * documented shapes (`support/analytics-standin.ts`). Nothing here reaches
 * the real service; `azure-devops.live.test.ts` does, given an organization.
 */

// The kind reaches the stand-in only through the service fetch.
afterAll(closeNetwork());

const root = mkdtempSync(join(tmpdir(), "novi-ado-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const DAY = 86_400_000;
const START = Date.UTC(2026, 8, 7);
const NOW = Date.UTC(2026, 11, 10, 15, 30);

let org: Organization;
let standIn: AnalyticsStandIn;
let harness: CopyHarness;
let waits: number[] = [];
/** The clock requests wait by: a wait passes at once, and moves it on. */
let clock = 0;

function service(): SyncedContext {
  return throughFetch({
    fetch: createServiceFetch(createConnectContext({ allowedHosts: ["127.0.0.1"] }), {
      loopbackHttp: "any",
      now: () => clock,
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    }),
  });
}

const kind = () =>
  azureDevOpsBoards({
    analyticsOrigin: standIn.origin,
    loginOrigin: `${standIn.origin}/login`,
    now: () => org.now,
  });

const PAT: FormValue = {
  organization: "fabrikam",
  signIn: "pat",
  token: "pat-right",
  boardDays: 30,
};

function harnessFor(config: FormValue = PAT): CopyHarness {
  return new CopyHarness({
    folder: mkdtempSync(join(root, "source-")),
    kind: kind(),
    config,
    service: service(),
  });
}

beforeEach(async () => {
  org = new Organization({
    projects: 2,
    itemsPerProject: 30,
    revisionsPerItem: 3,
    users: 6,
    start: START,
    now: NOW,
    boardDays: 45,
  });
  standIn = await new AnalyticsStandIn(org, { pageSize: 25 }).start();
  harness = harnessFor();
  waits = [];
  clock = 1_000_000;
});
afterEach(() => standIn.stop());

const revisionCount = () =>
  [...org.items.values()].reduce((sum, item) => sum + item.revisions.length, 0);

/** The board's rows from a day on, as the copy should count them. */
function boardFrom(day: string) {
  const from = Number(day.replaceAll("-", ""));
  const rows = org.board.filter((row) => row.DateSK >= from);
  return { rows: rows.length, items: rows.reduce((sum, row) => sum + row.weight, 0) };
}

const dayBefore = (ms: number, days: number) =>
  new Date(ms - days * DAY).toISOString().slice(0, 10);

describe("Azure DevOps Boards", () => {
  it("copies every table, with keys, relations, custom fields by their names, and instants as instants", async () => {
    expect(await harness.pass()).toMatchObject({ finished: true });
    const declaration = harness.published?.declaration;
    expect(declaration?.tables.map((table) => table.name)).toEqual([
      "projects",
      "users",
      "teams",
      "areas",
      "team_areas",
      "iterations",
      "tags",
      "work_items",
      "work_item_revisions",
      "work_item_links",
      "board_days",
    ]);
    const items = declaration?.tables.find((table) => table.name === "work_items");
    expect(items?.key).toEqual(["id"]);
    expect(items?.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "title",
        "state",
        "story_points",
        "assigned_to",
        "area_path",
        "iteration_path",
        "parent_id",
        "risk_level",
        "customer",
        "estimate_days",
      ]),
    );
    expect(items?.relations).toEqual(
      expect.arrayContaining([
        { column: "area_key", table: "areas", references: "area_key" },
        { column: "parent_id", table: "work_items", references: "id" },
        { column: "assigned_to_key", table: "users", references: "user_key" },
      ]),
    );

    expect(await harness.value("SELECT count(*) FROM work_items")).toBe(BigInt(org.items.size));
    expect(await harness.value("SELECT count(*) FROM work_item_revisions")).toBe(
      BigInt(revisionCount()),
    );
    expect(await harness.value("SELECT count(*) FROM work_item_links")).toBe(
      BigInt(org.links.length),
    );
    expect(await harness.value("SELECT count(*) FROM team_areas")).toBe(8n);
    expect(await harness.value("SELECT count(*) FROM projects")).toBe(2n);

    // An instant is the same instant, whatever zone Analytics wrote it in.
    const item = org.items.get(7);
    const last = item?.revisions.at(-1);
    expect(await harness.value("SELECT epoch_ms(changed_date) FROM work_items WHERE id = 7")).toBe(
      BigInt(last?.changed ?? 0),
    );
    // Names are looked up from the tables they live on.
    const [row] = await harness.query(
      "SELECT assigned_to, area_path, project, customer, risk_level FROM work_items WHERE id = 7",
    );
    expect(row).toEqual([
      last?.assigned === null || last?.assigned === undefined
        ? null
        : org.users[last.assigned]?.name,
      (item?.area ?? 0) === 0 ? "Fabrikam Fiber" : `Fabrikam Fiber\\Area ${item?.area}`,
      "Fabrikam Fiber",
      last?.customer ?? null,
      last?.risk ?? null,
    ]);
    // An iteration's days are the organization's days.
    expect(
      await harness.value(
        "SELECT strftime(start_date, '%Y-%m-%d') FROM iterations WHERE name = 'Sprint 1' AND project_key IN (SELECT project_key FROM projects WHERE name = 'Fabrikam Fiber')",
      ),
    ).toBe(new Date(START).toISOString().slice(0, 10));
    // The current revision is current; the one before it was revised when the next came.
    const revisions = await harness.query(
      "SELECT revision, is_current, epoch_ms(revised_date) FROM work_item_revisions WHERE work_item_id = 7 ORDER BY revision",
    );
    expect(revisions.at(-1)?.[1]).toBe(true);
    if (revisions.length > 1) {
      expect(revisions.at(-2)?.slice(1)).toEqual([false, BigInt(last?.changed ?? 0)]);
    }

    // The cumulative flow: the board days asked for, counted.
    const expected = boardFrom(dayBefore(NOW, 30));
    expect(await harness.value("SELECT count(*) FROM board_days")).toBe(BigInt(expected.rows));
    expect(await harness.value("SELECT sum(work_items) FROM board_days")).toBe(
      BigInt(expected.items),
    );
    expect(
      await harness.value(
        "SELECT count(*) FROM board_days WHERE lane = '' AND team_key IS NOT NULL",
      ),
    ).toBeGreaterThan(0n);

    // One look at the metadata, and the organization's projects once.
    expect(standIn.sent("$metadata")).toHaveLength(1);
    expect(standIn.sent("Projects", null).length).toBe(2);
    // Every page is asked to be small, so a sync holds little at once; the metadata is no page.
    const pages = standIn.requests.filter(
      (each) => each.set !== "token" && each.set !== "$metadata",
    );
    expect(pages.length).toBeGreaterThan(0);
    for (const each of pages) {
      const asked = Number(/^odata\.maxpagesize=(\d+)$/.exec(each.prefer ?? "")?.[1]);
      expect(asked).toBeGreaterThanOrEqual(50);
      expect(asked).toBeLessThanOrEqual(1000);
    }
  });

  it("syncs what changed, what is new, and what is gone, and nothing else", async () => {
    await harness.pass();
    const before = await harness.value("SELECT count(*) FROM board_days");
    org.advance(DAY);
    org.change(7, { title: "Renamed" });
    const added = org.add(1, "A new bug");
    const parent = [...org.items.values()].find((item) => item.parent !== null)?.parent as number;
    org.delete(parent);
    const link = org.relate(2, 3);
    const removed = org.links.find((each) => each.SourceWorkItemId !== parent)
      ?.WorkItemLinkSK as number;
    org.unrelate(removed);
    org.advance(5 * 60_000);
    standIn.requests.length = 0;

    expect(await harness.pass()).toMatchObject({ finished: true });

    // Work items: the changes of each project, then the IDs it still has (first pages).
    const workItems = standIn
      .sent("WorkItems")
      .filter((each) => each.query.$skiptoken === undefined);
    expect(workItems.map((each) => [each.project, Object.keys(each.query).sort()])).toEqual([
      ["Fabrikam Fiber", ["$filter", "$select"]],
      ["Fabrikam Fiber", ["$select"]],
      ["Project 1", ["$filter", "$select"]],
      ["Project 1", ["$select"]],
    ]);
    expect(workItems[0]?.query.$filter).toMatch(
      /^AnalyticsUpdatedDate ge \d{4}-\d\d-\d\dT[\d:.]+Z$/,
    );
    expect(workItems[1]?.query.$select).toBe("WorkItemId");
    expect(
      standIn.sent("WorkItemRevisions").every((each) => each.query.$filter !== undefined),
    ).toBe(true);

    expect(await harness.value("SELECT title FROM work_items WHERE id = 7")).toBe("Renamed");
    expect(await harness.value(`SELECT title FROM work_items WHERE id = ${added}`)).toBe(
      "A new bug",
    );
    expect(await harness.value(`SELECT count(*) FROM work_items WHERE id = ${parent}`)).toBe(0n);
    expect(await harness.value("SELECT count(*) FROM work_items")).toBe(BigInt(org.items.size));
    // Revisions: the new one, the one it revised, and none of the deleted item's.
    expect(await harness.value("SELECT count(*) FROM work_item_revisions")).toBe(
      BigInt(revisionCount()),
    );
    const changed = org.items.get(7)?.revisions ?? [];
    expect(
      await harness.query(
        `SELECT is_current, epoch_ms(revised_date) FROM work_item_revisions WHERE work_item_id = 7 AND revision = ${changed.length - 1}`,
      ),
    ).toEqual([[false, BigInt(changed.at(-1)?.changed ?? 0)]]);
    // Links: the new one, without the removed one or the deleted item's.
    const links = await harness.query("SELECT link_key FROM work_item_links ORDER BY link_key");
    expect(links.map((each) => Number(each[0]))).toEqual(
      org.links
        .filter((each) => each.DeletedDate === null)
        .map((each) => each.WorkItemLinkSK)
        .sort((a, b) => a - b),
    );
    expect(links.map((each) => Number(each[0]))).toContain(link);
    // Board days: from the day before the last one read, and the new day.
    const days = standIn
      .sent("WorkItemBoardSnapshot")
      .filter((each) => each.query.$skiptoken === undefined);
    expect(days).toHaveLength(2);
    expect(days[0]?.query.$apply).toContain(`DateSK ge ${dayBefore(NOW, 1).replaceAll("-", "")}`);
    expect(await harness.value("SELECT count(*) FROM board_days")).toBe(
      BigInt(Number(before) + boardFrom(dayBefore(org.now, 0)).rows),
    );
  });

  it("reads a table in full again when a field is added or removed, and once a week", async () => {
    await harness.pass();
    org.customFields.set("Custom_Region", {
      name: "Custom_Region",
      type: "Edm.String",
      reference: "Custom.Region",
      display: "Region",
    });
    org.customFields.delete("Custom_Customer");
    org.advance(60 * 60_000);
    standIn.requests.length = 0;
    await harness.pass();
    expect(standIn.sent("WorkItems").every((each) => each.query.$filter === undefined)).toBe(true);
    const columns = await harness.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'work_items'",
    );
    const names = columns.map((each) => each[0]);
    expect(names).toContain("region");
    expect(names).not.toContain("customer");

    // A sync of changes, then a full read once a week has passed.
    standIn.requests.length = 0;
    org.advance(60 * 60_000);
    await harness.pass();
    expect(standIn.sent("WorkItems")[0]?.query.$filter).toBeDefined();
    org.advance(7 * DAY);
    standIn.requests.length = 0;
    await harness.pass();
    expect(standIn.sent("WorkItems").every((each) => each.query.$filter === undefined)).toBe(true);
    expect(await harness.value("SELECT count(*) FROM work_items")).toBe(BigInt(org.items.size));
  });

  it("goes on from the page it stopped at", async () => {
    standIn.options.pageSize = 10;
    // A clock that moves on with every look at it: the pass stops part way through revisions.
    let ticks = 0;
    const end = await harness.pass({ now: () => ticks++, until: 40 });
    expect(end).toMatchObject({ finished: false, stoppedBy: "time-limit" });
    standIn.requests.length = 0;
    expect(await harness.pass()).toMatchObject({ finished: true });
    // It went on with Analytics' link to the next page, not from the start.
    const first = standIn.requests.find(
      (each) => each.set !== "$metadata" && each.set !== "Projects",
    );
    expect(first?.query.$skiptoken).toBeDefined();
    expect(await harness.value("SELECT count(*) FROM work_item_revisions")).toBe(
      BigInt(revisionCount()),
    );
    expect(await harness.value("SELECT count(*) FROM work_items")).toBe(BigInt(org.items.size));
    expect(await harness.value("SELECT count(DISTINCT link_key) FROM work_item_links")).toBe(
      BigInt(org.links.length),
    );
  });

  it("waits when Analytics asks, and stops to go on later when the wait is long", async () => {
    standIn.throttle = { count: 1, retryAfter: 3 };
    expect(await harness.pass()).toMatchObject({ finished: true });
    expect(waits).toEqual([3000]);

    org.advance(60 * 60_000);
    standIn.throttle = { count: 1, retryAfter: 600 };
    const end = await harness.pass();
    expect(end).toMatchObject({ finished: false, stoppedBy: "throttled", retryAfterMs: 600_000 });
    // The server queues the next sync once the wait is over.
    clock += 600_000;
    expect(await harness.pass()).toMatchObject({ finished: true });
  });

  it("says plainly what is wrong with the token, the projects, or the address", async () => {
    const wrong = harnessFor({ ...PAT, token: "pat-wrong" });
    await expect(wrong.pass()).rejects.toMatchObject({
      code: "datasource-unavailable",
      message: expect.stringContaining("Analytics (Read)"),
    });
    const missing = harnessFor({
      ...PAT,
      projects: "chosen",
      projectNames: "Fabrikam Fiber\nNo Such Project",
    });
    await expect(missing.pass()).rejects.toMatchObject({
      message: "There is no project named No Such Project that the account can read.",
    });
    // A name of any length is cut in what Novi says of it.
    const long = harnessFor({ ...PAT, projects: "chosen", projectNames: "P".repeat(300) });
    await expect(long.pass()).rejects.toMatchObject({
      message: `There is no project named ${"P".repeat(99)}… that the account can read.`,
    });
    const unknown = harnessFor({ ...PAT, organization: "contoso" });
    await expect(unknown.pass()).rejects.toMatchObject({
      message: expect.stringContaining("no Analytics feed at this address"),
    });
    await expect(
      kind().connect({ ...PAT, organization: "../other" }, service()),
    ).rejects.toMatchObject({
      code: "invalid-request",
    });

    // An account that cannot read every project must choose the projects.
    standIn.options.readable = ["Project 1"];
    await expect(harnessFor().pass()).rejects.toMatchObject({
      message:
        "The account cannot read every project in the organization. Choose the projects it can read.",
    });
    const chosen = harnessFor({ ...PAT, projects: "chosen", projectNames: "project 1" });
    expect(await chosen.pass()).toMatchObject({ finished: true });
    expect(await chosen.value("SELECT count(*) FROM work_items")).toBe(30n);
    expect(await chosen.value("SELECT name FROM projects")).toBe("Project 1");
  });

  it("follows a link to the next page only within the feed", async () => {
    standIn.nextLinkTo = "https://elsewhere.example.com/fabrikam/_odata/v2.0/Projects?$skiptoken=1";
    standIn.options.pageSize = 1;
    await expect(harness.pass()).rejects.toMatchObject({
      message: expect.stringContaining("leads away from its feed"),
    });
  });

  it("leaves out the properties it asks for when the address would be too long", async () => {
    const wide = new Organization({ ...org.options, extraFields: 120 });
    await standIn.stop();
    standIn = await new AnalyticsStandIn(wide, { pageSize: 25 }).start();
    org = wide;
    const long = harnessFor();
    expect(await long.pass()).toMatchObject({ finished: true });
    expect(standIn.sent("WorkItems").every((each) => each.query.$select === undefined)).toBe(true);
    expect(
      await long.value("SELECT extra_field_with_a_long_name_120 FROM work_items WHERE id = 1"),
    ).toBe("20-1");
  });

  it("signs in as a Microsoft Entra service principal, asking for a token once", async () => {
    standIn.options.principal = {
      tenantId: "contoso.onmicrosoft.com",
      clientId: "app",
      clientSecret: "s3cret",
    };
    const entra: FormValue = {
      organization: "fabrikam",
      signIn: "entra",
      tenantId: "contoso.onmicrosoft.com",
      clientId: "app",
      clientSecret: "s3cret",
    };
    const principal = harnessFor(entra);
    expect(await principal.pass()).toMatchObject({ finished: true });
    expect(standIn.sent("token")).toHaveLength(1);
    await expect(harnessFor({ ...entra, clientSecret: "wrong" }).pass()).rejects.toMatchObject({
      message: expect.stringContaining("did not accept the tenant ID, client ID, and secret"),
    });
    await expect(
      kind().connect(
        { ...entra, where: "server", serverUrl: `${standIn.origin}/tfs/DefaultCollection` },
        service(),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Sign in with a personal access token"),
    });
  });

  it("reads an Azure DevOps Server collection", async () => {
    await standIn.stop();
    standIn = await new AnalyticsStandIn(org, {
      collection: ["tfs", "DefaultCollection"],
      pageSize: 25,
    }).start();
    const server = harnessFor({
      where: "server",
      serverUrl: `${standIn.origin}/tfs/DefaultCollection`,
      signIn: "pat",
      token: "pat-right",
    });
    const connection = await server.kind.connect(server.config, server.service);
    expect(await connection.test(AbortSignal.timeout(30_000))).toEqual({
      version: "Azure DevOps Server Analytics v2.0",
    });
    expect(await server.pass()).toMatchObject({ finished: true });
    expect(await server.value("SELECT count(*) FROM work_items")).toBe(BigInt(org.items.size));
  });

  it("asks for changed revisions by when they changed where Analytics has no update time", async () => {
    org.without.add("WorkItemRevision.AnalyticsUpdatedDate");
    await harness.pass();
    org.advance(DAY);
    org.change(7);
    org.advance(5 * 60_000);
    standIn.requests.length = 0;
    await harness.pass();
    expect(standIn.sent("WorkItemRevisions")[0]?.query.$filter).toMatch(
      /^ChangedDate ge \S+ or \(RevisedDate ge \S+ and RevisedDate lt 9999-01-01T00:00:00Z\)$/,
    );
    expect(await harness.value("SELECT count(*) FROM work_item_revisions")).toBe(
      BigInt(revisionCount()),
    );
    expect(
      await harness.value(
        "SELECT count(*) FROM work_item_revisions WHERE work_item_id = 7 AND is_current",
      ),
    ).toBe(1n);
  });

  it("keeps custom fields where the metadata does not annotate them", async () => {
    org.annotated = false;
    expect(await harness.pass()).toMatchObject({ finished: true });
    const columns = await harness.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'work_items'",
    );
    expect(columns.map((each) => each[0])).toEqual(
      expect.arrayContaining(["risk_level", "customer", "estimate_days", "title", "state"]),
    );
  });

  it("keeps credentials out of what the copy depends on", () => {
    const boards = kind();
    expect(boards.scope(PAT)).toEqual(boards.scope({ ...PAT, token: "another" }));
    expect(boards.scope({ ...PAT, organization: "Fabrikam" })).toEqual(boards.scope(PAT));
    expect(boards.scope({ ...PAT, projects: "chosen", projectNames: "B\nA" })).toEqual(
      boards.scope({ ...PAT, projects: "chosen", projectNames: "a, b" }),
    );
    expect(boards.scope({ ...PAT, organization: "other" })).not.toEqual(boards.scope(PAT));
  });
});

it("lists projects before any is chosen and searches at Analytics, quoting apostrophes", async () => {
  const list = kind().listChoices;
  if (!list) throw new Error("No projects list");
  const ask = (search: string) =>
    list({ ...PAT, projects: "chosen" }, service(), {
      list: "projects",
      search,
      limit: 1,
      signal: AbortSignal.timeout(10_000),
      heldSecret: () => {},
    });
  expect(await ask("")).toEqual({ choices: ["Fabrikam Fiber"], more: 1 });
  expect(await ask("ject 1")).toEqual({ choices: ["Project 1"], more: 0 });
  expect(await ask("O'Hare")).toEqual({ choices: [], more: 0 });
});
