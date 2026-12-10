import { type ChildProcess, fork } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FormValue } from "@novi/core";
import { amazonDynamoDb, createConnectContext, createServiceFetch } from "../../src/index.ts";
import { CopyHarness } from "../support/copy-harness.ts";
import { DynamoStandIn, item, STAND_IN_KEY, type WireItem } from "../support/dynamodb-standin.ts";

/**
 * Measures syncs of Amazon DynamoDB against the stand-in, serving two
 * tables from a process of its own:
 *
 *     node packages/connectors/test/measure/dynamodb.measure.ts [small items] [wide items]
 *
 * `small`: a million items of three attributes by default. `wide`: 50,000
 * items of 100 attributes in four shapes (numbers; text; lists and maps;
 * and attributes the first shape holds as numbers holding text). The first
 * sync reads both; the second reads `wide` split by its `type`. Each is read
 * at a ceiling of 40,000 read units a second, so the time is Novi's and the
 * stand-in's; what the default ceiling would take is said beside it. It
 * prints how long each took, the requests sent, the read units by the
 * stand-in's count, the copy's size, the most memory this process held,
 * and the load average. The copies are written under the worktree's
 * `tmp/` and removed after.
 */

const SHAPES = ["number", "text", "nested", "mixed"] as const;

/** An item of the wide table: 100 attributes, by its shape. */
function wideItem(index: number): WireItem {
  const shape = SHAPES[index % SHAPES.length] as (typeof SHAPES)[number];
  const values: Record<string, unknown> = { id: `w${index}`, type: shape };
  for (let n = 0; n < 98; n++) {
    switch (shape) {
      case "number":
        values[`a${n}`] = { N: n % 2 === 0 ? String(index * n) : `${index}.${n}` };
        break;
      case "text":
        values[`b${n}`] = `text ${index} ${n}`;
        break;
      case "nested":
        values[`c${n}`] = n % 2 === 0 ? [index, n, `x${n}`] : { at: index, n };
        break;
      case "mixed":
        // The number shape's attributes, holding text here.
        values[`a${n}`] = `a ${n}`;
        break;
    }
  }
  return item(values);
}

async function serve(small: number, wide: number): Promise<void> {
  const standIn = new DynamoStandIn();
  standIn.define("small", { partition: { name: "id", type: "S" } });
  for (let at = 0; at < small; at += 10_000) {
    const batch: WireItem[] = [];
    for (let index = at; index < Math.min(small, at + 10_000); index++) {
      batch.push(
        item({
          id: `s${String(index).padStart(7, "0")}`,
          n: { N: String(index) },
          flag: index % 3 === 0,
        }),
      );
    }
    standIn.put("small", ...batch);
  }
  standIn.define("wide", { partition: { name: "id", type: "S" } });
  for (let at = 0; at < wide; at += 5_000) {
    const batch: WireItem[] = [];
    for (let index = at; index < Math.min(wide, at + 5_000); index++) batch.push(wideItem(index));
    standIn.put("wide", ...batch);
  }
  await standIn.start();
  const tables = [...standIn.tables.values()].map((table) => ({
    name: table.name,
    items: table.items.size,
    bytes: table.bytes,
  }));
  process.send?.({ origin: standIn.origin, tables });
  process.on("message", async (message) => {
    if (message === "count") {
      process.send?.({ units: standIn.units, items: standIn.itemsSent, bytes: standIn.bytesSent });
      return;
    }
    await standIn.stop();
    process.exit(0);
  });
}

function next(child: ChildProcess): Promise<unknown> {
  return new Promise((done) => child.once("message", done));
}

async function measure(small: number, wide: number): Promise<void> {
  // The stand-in holds every item: it runs without the heap limit this process may be given.
  const child = fork(fileURLToPath(import.meta.url), ["--serve", String(small), String(wide)], {
    stdio: "inherit",
    execArgv: [],
  });
  const served = (await next(child)) as {
    origin: string;
    tables: { name: string; items: number; bytes: number }[];
  };
  for (const table of served.tables) {
    console.log(
      `${table.name}: ${table.items.toLocaleString("en-US")} items, ${(table.bytes / 1e6).toFixed(1)} MB as DynamoDB counts them.`,
    );
  }
  const root = resolve(fileURLToPath(import.meta.url), "../../../../../tmp/measure");
  mkdirSync(root, { recursive: true });
  let requests = 0;
  let units = 0;
  let peak = 0;
  let heap = 0;
  let outside = 0;
  const sampler = setInterval(() => {
    const now = process.memoryUsage();
    peak = Math.max(peak, now.rss);
    heap = Math.max(heap, now.heapUsed);
    outside = Math.max(outside, now.rss - now.heapTotal);
  }, 50);
  const counted = async () => {
    child.send("count");
    return (await next(child)) as { units: number; items: number; bytes: number };
  };
  const folders: string[] = [];
  try {
    const run = async (label: string, config: FormValue) => {
      const folder = mkdtempSync(join(root, "dynamodb-"));
      folders.push(folder);
      const harness = new CopyHarness({
        folder,
        kind: amazonDynamoDb({ onPage: (page) => (units += page.units) }),
        config: {
          region: "eu-west-1",
          signIn: "keys",
          accessKeyId: STAND_IN_KEY.accessKeyId,
          secretAccessKey: STAND_IN_KEY.secretAccessKey,
          endpoint: served.origin,
          readCeiling: 40_000,
          ...config,
        },
        service: {
          fetch: createServiceFetch(createConnectContext({ allowedHosts: ["127.0.0.1"] }), {
            loopbackHttp: "any",
            onRequest: () => requests++,
          }),
        },
      });
      requests = 0;
      units = 0;
      const sent = await counted();
      const before = process.memoryUsage().rss;
      peak = before;
      heap = 0;
      outside = 0;
      const load = loadavg()[0]?.toFixed(1);
      const started = performance.now();
      const end = await harness.pass();
      const seconds = (performance.now() - started) / 1000;
      const after = await counted();
      const bytes = harness.published ? statSync(harness.published.file).size : 0;
      console.log(
        `${label}: ${seconds.toFixed(1)} s, ${requests} requests, ${end.rows.toLocaleString("en-US")} rows, ${(after.units - sent.units).toLocaleString("en-US")} read units by the stand-in's count (${units.toLocaleString("en-US")} as the kind paid; ${Math.round((after.units - sent.units) / 100 / 60)} minutes at the default ceiling of 100 a second), ${((after.bytes - sent.bytes) / 1e6).toFixed(0)} MB of answers, copy ${(bytes / 1e6).toFixed(1)} MB, ${(before / 1e6).toFixed(0)} MB held before and at most ${(peak / 1e6).toFixed(0)} MB during (${((peak - before) / 1e6).toFixed(0)} MB more; JavaScript heap at most ${(heap / 1e6).toFixed(0)} MB, outside it at most ${(outside / 1e6).toFixed(0)} MB), load average ${load} then ${loadavg()[0]?.toFixed(1)}`,
      );
      for (const table of harness.published?.declaration.tables ?? []) {
        const rows = await harness.value(
          `SELECT count(*) FROM "${table.name.replaceAll('"', '""')}"`,
        );
        const types = new Map<string, number>();
        for (const column of table.columns)
          types.set(column.type, (types.get(column.type) ?? 0) + 1);
        console.log(
          `  ${table.name}: ${rows} rows, ${table.columns.length} columns (${[...types].map(([type, n]) => `${n} ${type}`).join(", ")})`,
        );
      }
    };
    await run("Both tables", { tables: "all" });
    await run("wide, split by type", {
      tables: "chosen",
      tableNames: "wide",
      splits: "wide: type",
    });
  } finally {
    clearInterval(sampler);
    child.send("stop");
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  }
}

const [mode, ...counts] = process.argv.slice(2);
if (mode === "--serve") await serve(Number(counts[0]), Number(counts[1]));
else await measure(Number(mode ?? 1_000_000) || 1_000_000, Number(counts[0] ?? 50_000) || 50_000);
