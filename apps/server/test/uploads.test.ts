import { channel } from "node:diagnostics_channel";
import { rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  type FileChoices,
  meRoutes,
  newId,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  uploadRoutes as routes,
  runRoutes,
  type StructuredQuery,
  UPLOAD_PART_BYTES,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { canUpload } from "../src/access/uploads.ts";
import { syncKey } from "../src/datasources/sync.ts";
import { dataSources, jobs as queue, syncedCopies, tables, uploads } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { factsPath, filePath, tidyUploads } from "../src/uploads/files.ts";
import { addOwnedQuestion } from "./support/dashboards.ts";
import { rawRequest, runResult } from "./support/sample-world.ts";
import type { TestClient, TestServer } from "./support/server.ts";
import { uploadsServer } from "./support/uploads.ts";

const { folder, begin, send, ready, jobs, save, people } = uploadsServer();
let server: TestServer;
let admin: TestClient;
let colleague: TestClient;
beforeAll(() => {
  ({ server, admin, colleague } = people());
});

it("asks the access module before accepting a file and never lets an agent upload", async () => {
  const body = { fileName: "rows.csv", size: 12 };
  for (const [client, status] of [
    [server.client(), 401],
    [colleague, 403],
  ] as const) {
    expect((await client.call(routes.begin, { body })).status).toBe(status);
  }
  const db = server.services.db;
  const user = await loadUserSubject(db, (await admin.ok(meRoutes.get, {})).user.id, null);
  if (!user) throw Error();
  expect(
    await canUpload(db, {
      ...user,
      invocation: {
        client: { id: newId(), kind: "personal", name: null },
        tokenId: newId(),
        tool: null,
        collectionIds: null,
        dataSourceIds: null,
        scopes: new Set(),
      },
    }),
  ).toBe(false);
  await admin.ok(routes.grant, {
    body: { groupId: EVERYONE_GROUP_ID, revision: 0, allowed: true },
  });
  const id = await ready("a\n1", undefined, colleague);
  expect(
    (await admin.call(routes.confirm, { params: { id }, body: { name: "Other", token: newId() } }))
      .status,
  ).toBe(404);
  await colleague.ok(routes.discard, { params: { id } });
});

it("refuses a part that ends short of the size it correctly declared", async () => {
  // In process, HTTP framing cannot catch a short write for the receiver.
  const { id } = await begin(10);
  const params = { id };
  expect((await send(id, "short", 0, admin, 10)).status).toBe(400);
  expect(await admin.ok(routes.status, { params })).toMatchObject({ received: 0, parts: [] });
  await admin.ok(routes.discard, { params });
});

it("counts complete parts once, in any order, with bounded writes and an hour's expiry", async () => {
  const limit = server.services.config.uploads.fileBytes;
  expect(
    (await admin.call(routes.begin, { body: { fileName: "rows.csv", size: limit + 1 } })).status,
  ).toBe(400);
  const full = await begin(limit);
  await admin.ok(routes.discard, { params: { id: full.id } });
  const { id } = await begin(UPLOAD_PART_BYTES + 1);
  const params = { id };
  const config = server.services.config;
  const shared = config.syncDir;
  try {
    config.syncDir = join(folder, "unshared");
    expect((await send(id, "z", 1)).body).toMatchObject({ error: { code: "unavailable" } });
  } finally {
    config.syncDir = shared;
  }
  expect((await send(id, "z", 1, admin, null)).status).toBe(400);
  expect((await send(id, "zz", 1, admin, 1)).status).toBe(400);
  expect((await send(id, "z", 1, colleague)).status).toBe(404);
  expect((await send(id, "z", 1)).body).toEqual({ received: 1 });
  expect((await send(id, "bb", 1)).status).toBe(400);
  expect((await send(id, "b", 1)).body).toEqual({ received: 1 });
  expect((await admin.call(routes.finish, { params })).status).toBe(400);
  expect((await send(id, new Uint8Array(UPLOAD_PART_BYTES + 1))).status).toBe(400);
  expect((await send(id, new Uint8Array(UPLOAD_PART_BYTES))).status).toBe(200);
  const finished = await Promise.all([
    admin.ok(routes.finish, { params }),
    admin.ok(routes.finish, { params }),
  ]);
  expect(finished[0]).toEqual(finished[1]);
  expect((await stat(filePath(server.services, id))).size).toBe(UPLOAD_PART_BYTES + 1);
  await server.services.db
    .update(uploads)
    .set({ expiresAt: new Date(0) })
    .where(eq(uploads.id, id));
  expect(
    (await admin.call(routes.confirm, { params, body: { name: "Expired", token: newId() } }))
      .status,
  ).toBe(404);
  await tidyUploads(server.services);
  await expect(stat(filePath(server.services, id))).rejects.toThrow();
});

it("reserves bytes across senders and releases abandoned files", async () => {
  const limits = server.services.config.uploads;
  const total = limits.totalBytes;
  limits.totalBytes = 15;
  try {
    const a = await begin(11),
      b = await begin(4, colleague);
    expect((await admin.call(routes.begin, { body: { fileName: "x", size: 1 } })).status).toBe(400);
    await admin.ok(routes.discard, { params: { id: a.id } });
    await colleague.ok(routes.discard, { params: { id: b.id } });
  } finally {
    limits.totalBytes = total;
  }
});

it("publishes once, asks through the pipeline and changes only what the person confirmed", async () => {
  const id = await ready(
    "id,price,ticket\n00123,12345678901234567890.1234567890,1234567890123456789\n",
  );
  const params = { id };
  const bad = await admin.ok(routes.preview, { params, body: { columns: [{ type: "date" }] } });
  expect(bad.problems[0]?.count).toBe(1);
  expect(
    (await admin.call(routes.confirm, { params, body: { name: "Invoices", token: bad.token } }))
      .status,
  ).toBe(400);
  const saved = await save(id, "Invoices");
  const source = saved.table?.source ?? "";
  const ask = async () =>
    resultRows(
      await runResult(admin, runRoutes.adHoc, {
        body: {
          query: {
            type: "structured",
            version: 1,
            datasourceId: source,
            source: { type: "table", table: "Invoices", schema: null },
            stages: [{}],
          },
        },
      }),
    );
  expect(await ask()).toEqual([
    { id: "00123", price: "12345678901234567890.1234567890", ticket: "1234567890123456789" },
  ]);
  const [table] = await server.services.db.select().from(tables);
  if (!table) throw Error();
  const ref = { id: table.id, revision: 1 };
  expect(
    (
      await colleague.call(routes.rename, {
        params: { id: ref.id },
        body: { revision: 1, name: "Stolen" },
      })
    ).status,
  ).toBe(404);
  const add = await ready(
    "ticket,price,id\n1234567890123456790,12345678901234567891.1234567890,00456",
    {
      ...ref,
      mode: "append",
    },
  );
  await save(add, "Invoices");
  expect(await ask()).toHaveLength(2);
  const replace = await ready("id,count\n7,1", { ...ref, revision: 2, mode: "replace" });
  await save(replace, "Invoices");
  expect(await ask()).toEqual([{ id: 7, count: 1 }]);
  await admin.ok(routes.rename, {
    params: { id: ref.id },
    body: { name: "Receipts", revision: 3 },
  });
  const info = await admin.ok(routes.manage, { params: { id: ref.id } });
  if (!info) throw Error();
  expect(info.name).toBe("Receipts");
  await admin.ok(routes.remove, {
    params: { id: ref.id },
    body: { revision: 4, impact: info.impact },
  });
  await jobs();
  expect(await admin.ok(routes.manage, { params: { id: ref.id } })).toBeNull();
});

it("limits simultaneous reservations and checks the configured width and file format at the routes", async () => {
  for (const [fileName, size] of [
    ["book.xlsx", 3],
    ["book.ods", 3],
    ["book.xls", 3],
    ["line.csv", 1024 ** 3],
  ] as const) {
    expect((await admin.call(routes.begin, { body: { fileName, size } })).status).toBe(400);
  }
  const held = await Promise.all([begin(1), begin(1), begin(1)]);
  expect((await admin.call(routes.begin, { body: { fileName: "x", size: 1 } })).status).toBe(429);
  for (const { id } of held) await admin.ok(routes.discard, { params: { id } });
  const limits = server.services.config.uploads;
  const columns = limits.columns;
  limits.columns = 2;
  try {
    for (const [file, status] of [
      ["a,b\n1,2", 200],
      ["a,b,c\n1,2,3", 400],
    ] as const) {
      const params = { id: await ready(file) };
      expect((await admin.call(routes.preview, { params, body: {} })).status).toBe(status);
      await admin.ok(routes.discard, { params });
    }
  } finally {
    limits.columns = columns;
  }
});

it("counts hidden uses without disclosing them, refuses stale readings, and checks permission again", async () => {
  const groupId = EVERYONE_GROUP_ID;
  const grant = async (allowed: boolean) => {
    const { revision } = await admin.ok(routes.permissions, {});
    await admin.ok(routes.grant, { body: { groupId, allowed, revision } });
  };
  await grant(true);
  const params = { id: await ready("region,price\nSouth,15", undefined, colleague) };
  const read = await colleague.ok(routes.preview, { params, body: {} });
  expect(read.groups).toEqual([]);
  const body = { token: read.token, name: "Markets" };
  await grant(false);
  expect((await colleague.call(routes.confirm, { params, body })).status).toBe(403);
  await grant(true);
  await colleague.ok(routes.confirm, { params, body });
  await jobs();
  expect((await colleague.ok(routes.status, { params })).table).toBeNull();
  const [table] = await server.services.db.select().from(tables).where(eq(tables.name, "Markets"));
  if (!table) throw Error();
  const target = { id: table.id, mode: "replace" as const, revision: 1 };
  const append = {
    id: await ready("region,quantity\nEast,1", { ...target, mode: "append" }, colleague),
  };
  const mismatch = await colleague.ok(routes.preview, { params: append, body: {} });
  expect(mismatch.problem).toContain("price");
  await colleague.ok(routes.discard, { params: append });
  const replace = { id: await ready("region,quantity\nEast,1", target, colleague) };
  const review = () => colleague.ok(routes.preview, { params: replace, body: {} });
  const first = await review();
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: table.datasourceId,
    source: { type: "table", schema: null, table: table.name },
    stages: [{ fields: [{ type: "column", name: "price" }] }],
  };
  const collectionId = ROOT_COLLECTION_ID;
  await admin.ok(questionRoutes.create, { body: { name: "Prices", collectionId, query } });
  await admin.ok(questionRoutes.create, {
    body: {
      name: "Just regions",
      collectionId,
      query: { ...query, stages: [{ fields: [{ type: "column", name: "region" }] }] },
    },
  });
  const board = await admin.ok(dashboardRoutes.create, { body: { name: "Sales", collectionId } });
  await addOwnedQuestion(admin, board.id, { name: "Pricing", query });
  const confirm = (token: string) =>
    colleague.call(routes.confirm, { params: replace, body: { token, name: "Markets" } });
  expect((await confirm(first.token)).status).toBe(409);
  const updated = await review();
  expect(updated.impact).toMatchObject({ names: [], others: 2, columns: ["price", "quantity"] });
  expect((await confirm(first.token)).status).toBe(409);
  const all = await admin.ok(routes.manage, { params: { id: table.id } });
  expect(all?.impact.names.sort()).toEqual(["Just regions", "Prices", "Sales · Pricing"]);
  const name = { id: await ready("x\n1") };
  const token = (await admin.ok(routes.preview, { params: name, body: {} })).token;
  expect(
    (await admin.call(routes.confirm, { params: name, body: { token, name: "mARKets" } })).status,
  ).toBe(409);
  await admin.ok(routes.discard, { params: name });
  expect((await confirm(updated.token)).status).toBe(200);
  await grant(false);
  while (await server.services.jobs.runNext()) {}
  expect((await admin.ok(routes.manage, { params: { id: table.id } }))?.revision).toBe(1);
  expect(await colleague.ok(routes.manage, { params: { id: table.id } })).toBeNull();
});

it("preserves calendar outliers as text in answers and downloads and reads valid boundaries exactly", async () => {
  const header = "iso,day,month,local,instant,leap,clock,offset";
  const valid = "2024-02-29,31/01/2026,01/31/2026,2026-01-01 00:00,2026-01-01T00:00Z";
  const edge = "0000-01-01,31/01/26,01/31/26,2026-12-31 24:00,2026-01-01T00:00+15:00";
  const accepted = ",29/02/2024,2026-12-31 23:59:59.999999999,2026-12-31T23:59:00-14:59";
  const id = await ready([header, ...Array(13).fill(valid + accepted), edge + accepted].join("\n"));
  const saved = await save(id, "Calendar");
  if (!saved.table) throw Error("No table");
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: saved.table.source,
    source: { type: "table", table: saved.table.name, schema: null },
    stages: [{}],
  };
  const result = await runResult(admin, runRoutes.adHoc, { body: { query } });
  expect(Object.values(resultRows(result).at(-1) ?? {})).toEqual([
    ...edge.split(","),
    Date.parse("2024-02-29"),
    Date.parse("2026-12-31T23:59:59.999Z"),
    Date.parse("2027-01-01T14:58Z"),
  ]);
  const download = await rawRequest(server, admin, runRoutes.downloadAdHoc, {
    body: { query, format: "csv" },
  });
  expect((await download.text()).trim().split("\r\n").at(-1)).toBe(
    `${edge},2024-02-29,2026-12-31 23:59:59.999,2027-01-01 14:58:00+00`,
  );
});

it("returns an unseen reservation after two minutes and gives a received part an hour", async () => {
  const id = (await begin(3)).id;
  const ttl = async () => {
    const [row] = await server.services.db
      .select({ seconds: sql<number>`extract(epoch from (${uploads.expiresAt}-now()))::int` })
      .from(uploads)
      .where(eq(uploads.id, id));
    return row?.seconds ?? 0;
  };
  const initial = await ttl();
  expect((await send(id, "a\n1")).status).toBe(200);
  expect(await ttl()).toBeGreaterThan(3500);
  await admin.ok(routes.discard, { params: { id } });
  expect(initial).toBeLessThanOrEqual(120);
  expect(initial).toBeGreaterThan(0);
});

it.each([false, true])(
  "reads instants across year one in both question languages and downloads (explicit %s)",
  async (explicit) => {
    const name = explicit ? "Explicit dates" : "Detected dates";
    const values = [
      "0001-01-01T00:00+14:59",
      "0001-01-01T00:00+01",
      "0001-01-01T00:00Z",
      "0001-01-01T00:00-01",
      "9999-12-31T23:59-14:59",
    ];
    const days = [
      "0001-12-31 (BC) 09:01:00+00",
      "0001-12-31 (BC) 23:00:00+00",
      "0001-01-01 00:00:00+00",
      "0001-01-01 01:00:00+00",
      "10000-01-01 14:58:00+00",
    ];
    const ms = [
      -62135650740000,
      -62135600400000,
      -62135596800000,
      -62135593200000,
      Date.parse("+010000-01-01T14:58Z"),
    ];
    const labels = values.map((_, i) => `stamp${i}`);
    const params = {
      id: await ready([labels.join(","), ...Array(17).fill(values.join(","))].join("\n")),
    };
    const review = await admin.ok(routes.preview, {
      params,
      body: {
        header: true,
        ...(explicit ? { columns: labels.map(() => ({ type: "instant" as const })) } : {}),
      },
    });
    expect(review.reading.columns.map((c) => c.type)).toEqual(labels.map(() => "instant"));
    await admin.ok(routes.confirm, { params, body: { name, token: review.token } });
    await jobs();
    const { table } = await admin.ok(routes.status, { params });
    if (!table) throw Error("No table");
    for (const query of [
      {
        type: "structured",
        version: 1,
        datasourceId: table.source,
        source: { type: "table", table: table.name, schema: null },
        stages: [{}],
      },
      {
        type: "native",
        version: 1,
        datasourceId: table.source,
        language: "sql",
        text: explicit ? 'SELECT * FROM "Explicit dates"' : 'SELECT * FROM "Detected dates"',
        tags: [],
      },
    ] satisfies Query[]) {
      const result = resultRows(await runResult(admin, runRoutes.adHoc, { body: { query } }));
      expect(result).toHaveLength(17);
      for (const i of [0, 13, 16]) expect(Object.values(result[i] ?? {})).toEqual(ms);
      const download = await rawRequest(server, admin, runRoutes.downloadAdHoc, {
        body: { query, format: "csv" },
      });
      expect((await download.text()).trim().split("\r\n").slice(1)).toEqual(
        Array(17).fill(days.join(",")),
      );
    }
  },
);

it("keeps what a draft's first preview found until the draft ends, and goes on without it", async () => {
  const params = { id: await ready("code,qty\n007,2\n008,x") };
  const facts = factsPath(server.services, params.id);
  const look = (columns: FileChoices["columns"]) =>
    admin.ok(routes.preview, { params, body: { header: true, columns } });
  await look([]);
  const { ino } = await stat(facts);
  await tidyUploads(server.services);
  const corrected = await look([{ name: "id" }, { type: "integer", emptyInvalid: true }]);
  expect(corrected.problems[1]).toMatchObject({ count: 1, examples: ["x"] });
  expect((await stat(facts)).ino).toBe(ino);
  await rm(facts);
  const { token } = await look([{ name: "id" }, { type: "integer", emptyInvalid: true }]);
  await admin.ok(routes.confirm, { params, body: { name: "Codes", token } });
  await jobs();
  const [row] = await server.services.db.select().from(uploads).where(eq(uploads.id, params.id));
  expect(row).toMatchObject({ stage: "done", plan: { reading: corrected.reading } });
  await expect(stat(facts)).rejects.toThrow();
  // As a preview overtaken by the one confirmed leaves them.
  await writeFile(facts, "");
  await tidyUploads(server.services);
  await expect(stat(facts)).rejects.toThrow();
});

it("says a preview's process ended in a file's words, and in the log with its source and nothing of the file", async () => {
  const params = { id: await ready("secret_heading,qty\nprivate_value,2") };
  const requests = channel("novi.engine.request");
  let ended = false;
  const end = (event: unknown) => {
    const { pid, method } = event as { pid: number; method: string };
    if (method !== "sampleFile" || ended) return;
    ended = true;
    process.kill(pid, "SIGKILL");
  };
  const start = server.logs.lines.length;
  requests.subscribe(end);
  try {
    // The words are a file's, not a question's.
    expect(await admin.call(routes.preview, { params, body: { header: true } })).toMatchObject({
      status: 503,
      body: {
        error: {
          code: "unavailable",
          message: expect.stringMatching(/^The file could not be read/),
        },
      },
    });
  } finally {
    requests.unsubscribe(end);
  }
  expect(ended).toBe(true);
  const [source] = await server.services.db.select().from(dataSources);
  const warnings = server.logs.lines.slice(start).filter((line) => line.level === "warn");
  expect(warnings).toMatchObject([
    {
      msg: "An engine process ended while reading an uploaded file.",
      datasourceId: source?.id,
      signal: "SIGKILL",
    },
  ]);
  expect(JSON.stringify(server.logs.lines.slice(start))).not.toMatch(
    /secret_heading|private_value|rows\.csv/,
  );
  const again = await admin.ok(routes.preview, { params, body: { header: true } });
  expect(again.reading.columns.map((c) => c.name)).toEqual(["secret_heading", "qty"]);
});

describe("an upload that stops its server each time it is read", () => {
  /**
   * Confirms a file and has the server killed in as many passes of it, each
   * leaving its claim and its count, the last at the job's try `attempts`.
   * Returns its id, as the server starts again.
   */
  async function killer(name: string, kills: number, attempts = kills): Promise<string> {
    const id = await ready("name,n\nNorth,1");
    const params = { id };
    const { token } = await admin.ok(routes.preview, { params, body: { header: true } });
    await admin.ok(routes.confirm, { params, body: { name, token } });
    const { db } = server.services;
    await db.update(syncedCopies).set({ claim: "killed", unendedPasses: kills });
    await db.update(dataSources).set({ syncStatus: "running" });
    await db
      .update(queue)
      .set({
        status: "running",
        attempts,
        // A first attempt is taken up as the server starts, and a later one when its lease has run out.
        leaseExpiresAt: new Date(attempts === 1 ? "2999-01-01" : 0),
      })
      .where(eq(queue.status, "queued"));
    await server.start();
    return id;
  }
  /** The key the jobs of the files' source have. */
  async function key(): Promise<string> {
    const [source] = await server.services.db.select().from(dataSources);
    return syncKey(source?.id ?? "");
  }
  /** Does the work that is due, and says how many copies were begun. */
  async function copiesBegun(): Promise<number> {
    const requests = channel("novi.engine.request");
    let begun = 0;
    const count = (event: unknown) => {
      if ((event as { method: string }).method === "declare") begun++;
    };
    requests.subscribe(count);
    try {
      await server.services.jobs.runDue();
      return begun;
    } finally {
      requests.unsubscribe(count);
    }
  }
  const failed = {
    stage: "failed",
    error: "This upload could not finish. Ask an administrator to check the data source.",
  };

  it("is read once more after the first, and not after the second", async () => {
    const once = await killer("Once", 1);
    expect(await copiesBegun()).toBe(1);
    expect(await admin.ok(routes.status, { params: { id: once } })).toMatchObject({
      stage: "done",
    });
    const twice = await killer("Twice", 2);
    expect(await copiesBegun()).toBe(0);
    expect(await admin.ok(routes.status, { params: { id: twice } })).toMatchObject(failed);
  });

  it.each(["failed", "failed and gone"])(
    "fails when it was the last try of its job, which is %s, and holds up no other",
    async (job) => {
      const id = await killer(`Last, ${job}`, 1, 3);
      const status = () => admin.ok(routes.status, { params: { id } });
      // The job has failed, and its server said nothing of the file.
      expect(await copiesBegun()).toBe(0);
      expect(await status()).toMatchObject({ stage: "reading" });
      if (job === "failed and gone") await server.services.db.delete(queue);
      server.clock.advance(60_000);
      expect(await copiesBegun()).toBe(0);
      expect(await status()).toMatchObject(failed);
      // A server only held up in it finds that the copy is no longer its own.
      const [copy] = await server.services.db.select().from(syncedCopies);
      expect(copy).toMatchObject({ claim: null, working: null });
      const next = await save(await ready("name,n\nNorth,1"), `After, ${job}`);
      expect(next).toMatchObject({ stage: "done", error: null });
    },
  );

  it("goes on where a pass ended to be followed by another", async () => {
    const id = await killer("In passes", 1);
    const { db } = server.services;
    // The job of the pass, and one that failed before it though it was asked for later.
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    await db.delete(queue);
    const its = { kind: "sync", payload: {}, dedupeKey: await key(), runAt: at(0) };
    await db.insert(queue).values([
      { ...its, id: newId(), status: "done", createdAt: at(1), finishedAt: at(4) },
      { ...its, id: newId(), status: "failed", createdAt: at(2), finishedAt: at(3) },
    ]);
    await db.update(syncedCopies).set({ claim: null, unendedPasses: 0 });
    await db.update(dataSources).set({
      syncStatus: "incomplete",
      syncProgress: { tables: 0, schemas: 0, through: null, stoppedBy: "time-limit" },
    });
    server.clock.advance(60_000);
    expect(await copiesBegun()).toBe(1);
    expect(await admin.ok(routes.status, { params: { id } })).toMatchObject({ stage: "done" });
  });

  it("is followed by no sync of the files that are kept, however long nobody asks", async () => {
    await killer("Kept out", 2);
    await copiesBegun();
    const { db } = server.services;
    await db.delete(queue);
    server.clock.advance(24 * 60 * 60_000);
    expect(await copiesBegun()).toBe(0);
    // Not even one that would find it held back.
    expect(await db.select().from(queue).where(eq(queue.kind, "sync"))).toEqual([]);
  });

  it("does not fail the next file", async () => {
    const id = await killer("Killer", 2);
    expect(await copiesBegun()).toBe(0);
    expect(await admin.ok(routes.status, { params: { id } })).toMatchObject(failed);
    const next = await save(await ready("name,n\nNorth,1"), "Next");
    expect(next).toMatchObject({ stage: "done", error: null });
  });
});
