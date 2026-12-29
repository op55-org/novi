import { copyFile, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  call,
  col,
  DEFAULT_CACHE_TTL_SECONDS,
  datasourceRoutes,
  type NativeQuery,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  type UploadStatus,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";
import { copyFolder } from "../src/datasources/connections.ts";
import { queueSync } from "../src/datasources/sync.ts";
import { dataSources, syncedCopies, tables, uploads } from "../src/db/schema.ts";
import { filePath } from "../src/uploads/files.ts";
import { runResult } from "./support/sample-world.ts";
import type { TestClient, TestServer } from "./support/server.ts";
import { uploadsServer } from "./support/uploads.ts";

/**
 * What an upload reads of the files kept before it, through the server. A
 * file moved out of its place fails any sync that opens it.
 * (`packages/connectors/test/files-kept.test.ts` has what a table holds
 * after each change to its files.)
 */
const { folder, ready, jobs, save, people } = uploadsServer();
let server: TestServer;
let admin: TestClient;
let source: string;
const originals: Record<string, string> = {};
beforeAll(async () => {
  ({ server, admin } = people());
  for (const [name, text] of [
    ["Boxes", "city,n\nBath,1\nOslo,2"],
    ["Trips", "id\n7\n8\n9"],
  ] as const) {
    const id = await ready(text);
    source = (await save(id, name)).table?.source ?? "";
    originals[name] = filePath(server.services, id);
  }
});

const away = async (name: string, isAway: boolean) => {
  const file = originals[name] ?? "";
  await (isAway ? rename(file, `${file}-away`) : rename(`${file}-away`, file));
};
const rows = async (table: string) => {
  const query: NativeQuery = {
    type: "native",
    version: 1,
    datasourceId: source,
    language: "sql",
    text: `SELECT * FROM "${table}"`,
    tags: [],
  };
  const { data } = await runResult(admin, runRoutes.adHoc, { body: { query, fresh: true } });
  return data;
};
const target = async (name: string, mode: "append" | "replace") => {
  const [table] = await server.services.db.select().from(tables).where(eq(tables.name, name));
  if (!table) throw Error(`There is no ${name}.`);
  return { id: table.id, revision: table.uploadRevision, mode } satisfies UploadStatus["target"];
};
it("keeps the results of the source made for them as any new source does", async () => {
  const { cacheTtlSeconds } = await admin.ok(datasourceRoutes.get, { params: { id: source } });
  expect(cacheTtlSeconds).toBe(DEFAULT_CACHE_TTL_SECONDS);
});

/** As the schedule queues it. */
const daily = () => queueSync(server.services, server.services.db, source, { sooner: true });
const syncNow = () => admin.ok(datasourceRoutes.sync, { params: { id: source } });

it("adds, replaces, removes and syncs without reading a kept file, until an administrator asks", async () => {
  await away("Boxes", true);
  await away("Trips", true);
  await save(await ready("n,city\n3,Rome", await target("Boxes", "append")), "Boxes");
  expect(await rows("Boxes")).toEqual([
    ["Bath", "Oslo", "Rome"],
    [1, 2, 3],
  ]);
  await save(await ready("x\nnew"), "Notes");
  await save(await ready("x\n5", await target("Notes", "replace")), "Notes");
  expect(await rows("Notes")).toEqual([[5]]);
  await remove("Notes");
  await daily();
  await jobs();
  expect((await rows("Boxes"))?.[1]).toEqual([1, 2, 3]);
  expect(await rows("Trips")).toEqual([[7, 8, 9]]);

  // Synced now or started over, every file is read: the sync fails until each is there.
  for (const again of [
    syncNow,
    () => admin.ok(datasourceRoutes.startCopyOver, { params: { id: source } }),
  ]) {
    await again();
    while (await server.services.jobs.runNext()) {}
    const [found] = await server.services.db.select().from(dataSources);
    expect(found?.syncStatus).toBe("failed");
  }
  await away("Boxes", false);
  await away("Trips", false);
  await daily();
  await jobs();
  expect((await rows("Boxes"))?.[1]).toEqual([1, 2, 3]);
  expect(await rows("Trips")).toEqual([[7, 8, 9]]);
});

/** The published copy's file. */
const published = async () => {
  const [copy] = await server.services.db.select().from(syncedCopies);
  return join(copyFolder(folder, source), copy?.file ?? "");
};
const remove = async (name: string) => {
  const { id, revision } = await target(name, "replace");
  const params = { id };
  const info = await admin.ok(routes.manage, { params });
  if (!info) throw Error(`${name} cannot be managed.`);
  await admin.ok(routes.remove, { params, body: { revision, impact: info.impact } });
  await jobs();
};

it.each(["damaged", "an older copy put back under its name"])(
  "makes a copy whose file is %s again from its files",
  async (what) => {
    const before = join(folder, "before");
    await copyFile(await published(), before);
    // As many rows in as many tables as the copy before holds.
    await save(await ready("id\n4\n5\n6", await target("Trips", "replace")), "Trips");
    const now = await published();
    await (what === "damaged" ? writeFile(now, what) : copyFile(before, now));
    await daily();
    await jobs();
    expect(await rows("Trips")).toEqual([[4, 5, 6]]);
    expect((await rows("Boxes"))?.[1]).toEqual([1, 2, 3]);
    const { copy } = await admin.ok(datasourceRoutes.get, { params: { id: source } });
    expect(copy?.lastRun?.note).toMatch(/made it again from its files/);
    await save(await ready("id\n7\n8\n9", await target("Trips", "replace")), "Trips");
  },
);

it("keeps nothing of a removed table when the copy's description is an earlier one's", async () => {
  const earlier = await readFile(`${await published()}.json`);
  await save(await ready("note\nunlisted-secret-text"), "Unlisted");
  await writeFile(`${await published()}.json`, earlier);
  await remove("Unlisted");
  expect((await readFile(await published())).includes("unlisted-secret-text")).toBe(false);
  expect((await rows("Boxes"))?.[1]).toEqual([1, 2, 3]);
});

it.each(["constructor", "valueOf", "hasOwnProperty", "__proto__"])(
  "keeps, replaces and removes a table named %s as any other",
  async (name) => {
    const holds = async (text: string) => (await readFile(await published())).includes(text);
    await save(await ready("note\nfirst-secret-text"), name);
    await daily();
    await jobs();
    expect(await rows(name)).toEqual([["first-secret-text"]]);
    await save(await ready("note\nsecond-secret-text", await target(name, "replace")), name);
    expect(await rows(name)).toEqual([["second-secret-text"]]);
    expect([await holds("first-secret-text"), await holds("second-secret-text")]).toEqual([
      false,
      true,
    ]);
    await remove(name);
    expect(await holds("second-secret-text")).toBe(false);
    expect((await rows("Boxes"))?.[1]).toEqual([1, 2, 3]);
  },
);

it("keeps an answer until its table's rows are added to or replaced", async () => {
  await save(await ready("n\n1\n2"), "Counted");
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: source,
    source: { type: "table", schema: null, table: "Counted" },
    stages: [{ aggregations: [{ name: "total", expr: call("sum", [col("n")]) }] }],
  };
  /** The total, and whether it was computed for this. */
  const ask = async () => {
    server.clock.advance(1000);
    const now = server.clock.now().toISOString();
    const { data, computedAt } = await runResult(admin, runRoutes.adHoc, { body: { query } });
    return [data, computedAt === now];
  };
  expect(await ask()).toEqual([[[3]], true]);
  expect(await ask()).toEqual([[[3]], false]);
  await save(await ready("n\n4", await target("Counted", "append")), "Counted");
  expect(await ask()).toEqual([[[7]], true]);
  await save(await ready("n\n5", await target("Counted", "replace")), "Counted");
  expect(await ask()).toEqual([[[5]], true]);
  expect(await ask()).toEqual([[[5]], false]);
  await remove("Counted");
});

it("adds rows that fit the total limit only in a copy made from nothing", async () => {
  await remove("Trips");
  await syncNow();
  await jobs();
  const [copy] = await server.services.db.select().from(syncedCopies);
  const sent = (await server.services.db.select().from(uploads)).reduce(
    (sum, { size, stage }) => sum + (stage === "done" ? size : 0),
    0,
  );
  const limits = server.services.config.uploads;
  const total = limits.totalBytes;
  const text = "n,city\n4,Lima";
  // A block of the file is 256 KiB: room for the copy of now and no block more.
  limits.totalBytes = sent + (copy?.bytes ?? 0) + text.length + 100_000;
  try {
    await save(await ready(text, await target("Boxes", "append")), "Boxes");
  } finally {
    limits.totalBytes = total;
  }
  expect((await rows("Boxes"))?.[1]).toEqual([1, 2, 3, 4]);
});
