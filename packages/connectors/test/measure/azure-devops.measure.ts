import { type ChildProcess, fork } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { azureDevOpsBoards, createConnectContext, createServiceFetch } from "../../src/index.ts";
import { AnalyticsStandIn, Organization } from "../support/analytics-standin.ts";
import { CopyHarness } from "../support/copy-harness.ts";

/**
 * Measures a first sync and a sync of changes of Azure DevOps Boards
 * against the stand-in, serving a generated organization from a process
 * of its own:
 *
 *     node packages/connectors/test/measure/azure-devops.measure.ts [items per project]
 *
 * Three projects of 10,000 work items each by default, about ten
 * revisions each. The sync of changes follows a day in which 1% of the
 * items changed, 100 were added, 30 deleted, and some links made and
 * removed. It prints how long each took, the requests sent, the copy's
 * size, the most memory this process held, and the load average. The
 * copies are written under the worktree's `tmp/` and removed after.
 */

const DAY = 86_400_000;
const START = Date.UTC(2024, 0, 1);
const NOW = Date.UTC(2026, 11, 10, 12);

const options = (items: number) => ({
  projects: 3,
  itemsPerProject: items,
  revisionsPerItem: 10,
  users: 300,
  start: START,
  now: NOW,
  boardDays: 365,
});

/** The stand-in's process: serves the organization, and makes a day of changes when told. */
async function serve(items: number): Promise<void> {
  const org = new Organization(options(items));
  const standIn = await new AnalyticsStandIn(org, { pageSize: 10_000 }).start();
  const revisions = [...org.items.values()].reduce((sum, item) => sum + item.revisions.length, 0);
  process.send?.({
    origin: standIn.origin,
    items: org.items.size,
    revisions,
    links: org.links.length,
  });
  process.on("message", async (message) => {
    if (message !== "change") {
      await standIn.stop();
      process.exit(0);
    }
    org.advance(DAY);
    const ids = [...org.items.keys()];
    for (let n = 0; n < Math.round(ids.length / 100); n++)
      org.change(ids[(n * 7919) % ids.length] as number);
    for (let n = 0; n < 100; n++) org.add(n % 3, `New item ${n}`);
    for (let n = 0; n < 30; n++) org.delete(ids[(n * 104_729 + 13) % ids.length] as number);
    for (let n = 0; n < 50; n++) org.relate(ids[n * 11] as number, ids[n * 13 + 1] as number);
    for (const link of org.links.slice(0, 20)) org.unrelate(link.WorkItemLinkSK);
    org.advance(5 * 60_000);
    process.send?.("changed");
  });
}

function next(child: ChildProcess): Promise<unknown> {
  return new Promise((done) => child.once("message", done));
}

async function measure(items: number): Promise<void> {
  const child = fork(fileURLToPath(import.meta.url), ["--serve", String(items)], {
    stdio: "inherit",
  });
  const served = (await next(child)) as {
    origin: string;
    items: number;
    revisions: number;
    links: number;
  };
  console.log(
    `Organization: ${served.items} work items, ${served.revisions} revisions, ${served.links} links, 365 board days.`,
  );
  const root = resolve(fileURLToPath(import.meta.url), "../../../../../tmp/measure");
  mkdirSync(root, { recursive: true });
  const folder = mkdtempSync(join(root, "ado-"));
  let clock = NOW;
  let requests = 0;
  let peak = 0;
  /** The most the JavaScript heap and memory outside it (buffers, DuckDB's own) held. */
  let heap = 0;
  let outside = 0;
  const sampler = setInterval(() => {
    const now = process.memoryUsage();
    peak = Math.max(peak, now.rss);
    heap = Math.max(heap, now.heapUsed);
    outside = Math.max(outside, now.rss - now.heapTotal);
  }, 100);
  try {
    const harness = new CopyHarness({
      folder,
      kind: azureDevOpsBoards({ analyticsOrigin: served.origin, now: () => clock }),
      config: { organization: "fabrikam", signIn: "pat", token: "pat-right" },
      ...(process.env.NOVI_MEASURE_COPY_MB
        ? { memoryLimitMb: Number(process.env.NOVI_MEASURE_COPY_MB) }
        : {}),
      service: {
        fetch: createServiceFetch(createConnectContext({ allowedHosts: ["127.0.0.1"] }), {
          loopbackHttp: "any",
          onRequest: () => requests++,
        }),
      },
    });
    const run = async (label: string) => {
      requests = 0;
      const before = process.memoryUsage().rss;
      peak = before;
      heap = 0;
      outside = 0;
      const load = loadavg()[0]?.toFixed(1);
      const started = performance.now();
      // The most held while each table was read (and, for the last, while the copy was finished).
      const byTable = new Map<string, number>();
      let table = "start";
      const watch = setInterval(() => {
        byTable.set(table, Math.max(byTable.get(table) ?? 0, process.memoryUsage().rss));
      }, 50);
      const end = await harness.pass({
        progress: (progress) => {
          table = progress.table ?? "finishing";
        },
      });
      clearInterval(watch);
      if (process.env.NOVI_MEASURE_TABLES) {
        for (const [name, rss] of byTable)
          console.log(`    ${name}: at most ${(rss / 1e6).toFixed(0)} MB`);
      }
      const seconds = (performance.now() - started) / 1000;
      const bytes = harness.published ? statSync(harness.published.file).size : 0;
      console.log(
        `${label}: ${seconds.toFixed(1)} s, ${requests} requests, ${end.rows} rows written, copy ${(bytes / 1e6).toFixed(1)} MB, ${(before / 1e6).toFixed(0)} MB held before and at most ${(peak / 1e6).toFixed(0)} MB during (${((peak - before) / 1e6).toFixed(0)} MB more; JavaScript heap at most ${(heap / 1e6).toFixed(0)} MB, outside it at most ${(outside / 1e6).toFixed(0)} MB), load average ${load} then ${loadavg()[0]?.toFixed(1)}`,
      );
    };
    await run("First sync");
    for (const table of harness.published?.declaration.tables ?? []) {
      console.log(
        `  ${table.name}: ${await harness.value(`SELECT count(*) FROM ${table.name}`)} rows`,
      );
    }
    child.send("change");
    await next(child);
    clock += DAY + 5 * 60_000;
    await run("Sync of changes");
  } finally {
    clearInterval(sampler);
    child.send("stop");
    rmSync(folder, { recursive: true, force: true });
  }
}

const [mode, count] = process.argv.slice(2);
if (mode === "--serve") await serve(Number(count));
else await measure(Number(mode ?? 10_000) || 10_000);
