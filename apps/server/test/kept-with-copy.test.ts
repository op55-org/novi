import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connection } from "@novi/connectors";
import {
  attr,
  authRoutes,
  call,
  col,
  datasourceRoutes,
  type Expr,
  lit,
  metadataRoutes,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  runRoutes,
  type StructuredQuery,
  settingsRoutes,
} from "@novi/core";
import { desc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataSources, queryExecutions, syncedCopies } from "../src/db/schema.ts";
import { type EngineDefinition, syncedEngine } from "../src/engines.ts";
import {
  type CachedResult,
  COLUMN_BYTES,
  COPY_ANSWER_SECONDS,
  ENTRY_BYTES,
  MemoryResultStore,
} from "../src/pipeline/cache.ts";
import { runError, runResult } from "./support/sample-world.ts";
import {
  changePerson,
  changeSource,
  createTestServer,
  makeGroup,
  type TestClient,
  type TestServer,
} from "./support/server.ts";
import { KEY, ledger, service } from "./support/synced-ledger.ts";
import { tableIdOf, tablesWithFields } from "./support/tables.ts";
import { opening, waitFor } from "./support/waiting.ts";

/**
 * An answer read from a copy Novi holds is kept, with nothing set, for as
 * long as it is what the copy answers: everything that could make it
 * another answer ends it, and one that can move by itself is never kept so.
 */

const build = vi.hoisted(() => ({ release: "1.0.0" }));
vi.mock("../src/db/database.ts", async (original) => ({
  ...(await original<typeof import("../src/db/database.ts")>()),
  get RELEASE() {
    return build.release;
  },
}));

/** What reached the copy, a hold for the next statement, and what the engine says of itself. */
const engine = {
  statements: 0,
  hold: null as Promise<void> | null,
  version: "v1",
  reading: 1,
};

function countedLedger(): EngineDefinition {
  const synced = syncedEngine(ledger);
  const { driver } = synced;
  return {
    ...synced,
    driver: {
      ...driver,
      get engineVersion() {
        return engine.version;
      },
      get readingRevision() {
        return engine.reading;
      },
      async connect(config, context): Promise<Connection> {
        const connection = await driver.connect(config, context);
        return {
          test: () => connection.test(),
          introspect: (options) => connection.introspect(options),
          close: () => connection.close(),
          async run(request, options) {
            engine.statements++;
            const hold = engine.hold;
            engine.hold = null;
            await hold;
            return connection.run(request, options);
          },
        };
      },
    },
  };
}

let server: TestServer;
let admin: TestClient;
let source: string;
let folder: string;

async function start(env: Record<string, string> = {}) {
  Object.assign(engine, { statements: 0, hold: null, version: "v1", reading: 1 });
  build.release = "1.0.0";
  Object.assign(service, { wait: null, refuse: null, hold: null, byKey: {}, oneByOne: false });
  service.rows = [
    { id: 1, amount: 10 },
    { id: 2, amount: 20 },
  ];
  folder = mkdtempSync(join(tmpdir(), "novi-kept-"));
  server = await createTestServer({
    engines: [countedLedger()],
    env: { NOVI_SYNC_DIR: folder, ...env },
  });
  admin = await server.setupAdmin();
  const created = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Ledger",
      engine: "ledger",
      settings: { book: "main", key: KEY },
      access: "query",
      profiling: false,
      // What is kept here is kept with its copy alone.
      cacheTtlSeconds: null,
    },
  });
  source = created.id;
  await jobs();
}
async function stop() {
  await server.stop();
  rmSync(folder, { recursive: true, force: true });
}
async function jobs() {
  while (await server.services.jobs.runNext()) {
    // Next.
  }
}
async function sync() {
  await admin.ok(datasourceRoutes.sync, { params: { id: source } });
  await jobs();
}

const query = (stage: StructuredQuery["stages"][number]): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: source,
  source: { type: "table", schema: null, table: "entries" },
  stages: [stage],
});
const total = () =>
  query({ aggregations: [{ name: "total", expr: call("sum", [col("amount")]) }] });
const handWritten = (text: string): Query => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: source,
  text,
  tags: [],
});

/** What the question answers, and how many statements it took. */
async function ask(asked: Query = total(), who = admin, fresh = false) {
  const before = engine.statements;
  const result = await runResult(who, runRoutes.adHoc, { body: { query: asked, fresh } });
  return { rows: resultRows(result), ran: engine.statements - before, result };
}
const totalOf = (value: number, ran: number) => ({ rows: [{ total: value }], ran });

/** Someone who sees the rows whose amount is their attribute's. */
async function limited(rowPolicy: Expr, amount = 10) {
  const group = await makeGroup(admin, "Limited");
  const person = await server.addUser(admin, {
    email: "mia@example.com",
    name: "Mia",
    groupIds: [group],
  });
  const id = (await person.me()).user.id;
  await changePerson(admin, id, { attributes: { amount } });
  const tableId = await tableIdOf(admin, source, "entries");
  const allow = async (policy: Expr | null) => {
    const { revision } = await admin.ok(permissionRoutes.data, { params: { id: source } });
    const scope = { kind: "table" as const, tableId };
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: source },
      body: {
        revision,
        grants: policy
          ? [{ groupId: group, datasourceId: source, scope, level: "query", rowPolicy: policy }]
          : [],
      },
    });
  };
  await allow(rowPolicy);
  return { person, id, allow };
}
const ownAmount = call("=", [col("amount"), attr("amount")]);

describe("an answer read from a copy", () => {
  beforeEach(() => start());
  afterEach(stop);

  it("is kept with nothing set, as the answer of now, and Refresh asks the copy again", async () => {
    const first = await ask();
    expect(first).toMatchObject(totalOf(30, 1));
    server.clock.advance(3 * 3_600_000);
    const again = await ask();
    expect(again).toMatchObject(totalOf(30, 0));
    // It says how old the copy is, and does not call itself an older answer; the record does.
    const { asOf, computedAt } = first.result;
    expect(again.result).toMatchObject({ fromCache: false, asOf, computedAt });
    const [record] = await server.services.db
      .select({ cacheHit: queryExecutions.cacheHit })
      .from(queryExecutions)
      .orderBy(desc(queryExecutions.startedAt))
      .limit(1);
    expect(record?.cacheHit).toBe(true);

    const refreshed = await ask(total(), admin, true);
    expect(refreshed).toMatchObject(totalOf(30, 1));
    expect(await ask()).toMatchObject({
      ran: 0,
      result: { computedAt: refreshed.result.computedAt },
    });
  });

  const ends: [string, () => Promise<unknown>, number?][] = [
    [
      "a sync brings other rows",
      async () => {
        service.rows.push({ id: 3, amount: 5 });
        await sync();
      },
      35,
    ],
    ["a sync brings the same rows", sync],
    [
      "the copy is started over",
      async () => {
        service.rows = [{ id: 9, amount: 1 }];
        await admin.ok(datasourceRoutes.startCopyOver, { params: { id: source } });
        await jobs();
      },
      1,
    ],
    [
      // As a database restored from a backup counts again from where it was.
      "a copy is published under a generation used before",
      async () => {
        service.rows.push({ id: 3, amount: 5 });
        await sync();
        await server.services.db
          .update(dataSources)
          .set({ metadataGeneration: generation })
          .where(eq(dataSources.id, source));
      },
      35,
    ],
    [
      "a field means something else",
      async () => {
        const [table] = await tablesWithFields(admin, source);
        const field = table?.fields.find((each) => each.name === "amount");
        if (!field) throw new Error("No amount.");
        await admin.ok(metadataRoutes.updateField, {
          params: { id: field.id },
          body: { expected: field, semanticType: "currency" },
        });
      },
    ],
    [
      "the source's time zone changes",
      async () => {
        const { settingsVersion } = await admin.ok(datasourceRoutes.get, {
          params: { id: source },
        });
        await changeSource(admin, source, { timeZone: "Asia/Tokyo", settingsVersion });
      },
    ],
    [
      "the report's time zone changes",
      async () => {
        const { revision } = await admin.ok(settingsRoutes.get, {});
        await admin.ok(settingsRoutes.update, {
          body: { revision, reportTimeZone: "Asia/Tokyo" },
        });
      },
    ],
    [
      "the week starts on another day",
      async () => {
        const { revision, weekStart } = await admin.ok(settingsRoutes.get, {});
        await admin.ok(settingsRoutes.update, {
          body: { revision, weekStart: weekStart === 1 ? 0 : 1 },
        });
      },
    ],
    ["the engine's values are read another way", async () => engine.reading++],
    [
      "another version of the engine computes",
      async () => {
        engine.version = "v2";
      },
    ],
    [
      "another release of Novi computes",
      async () => {
        build.release = "1.1.0";
      },
    ],
    [
      "an answer may hold fewer rows",
      async () => {
        server.services.pipeline.limits.maxRows--;
      },
    ],
  ];
  let generation = 0;
  it.each(ends)("ends when %s", async (_, change, after = 30) => {
    const [row] = await server.services.db
      .select({ generation: dataSources.metadataGeneration })
      .from(dataSources);
    generation = Number(row?.generation);
    expect(await ask()).toMatchObject(totalOf(30, 1));
    expect(await ask()).toMatchObject(totalOf(30, 0));
    await change();
    expect(await ask()).toMatchObject(totalOf(after, 1));
    expect(await ask()).toMatchObject(totalOf(after, 0));
  });

  it("is only for who sees the same rows, by their policy and attributes as they are", async () => {
    const { person, id, allow } = await limited(ownAmount);
    expect(await ask()).toMatchObject(totalOf(30, 1));
    expect(await ask(total(), person)).toMatchObject(totalOf(10, 1));
    expect(await ask(total(), person)).toMatchObject(totalOf(10, 0));
    await changePerson(admin, id, { attributes: { amount: 20 } });
    expect(await ask(total(), person)).toMatchObject(totalOf(20, 1));
    await allow(call(">", [col("amount"), attr("amount")]));
    expect((await ask(total(), person)).rows).toEqual([{ total: null }]);
    await allow(null);
    expect((await runError(person, runRoutes.adHoc, { body: { query: total() } })).code).toMatch(
      /not-found|forbidden/,
    );
  });

  it("is not kept where it can move by itself", async () => {
    const later = call(">", [call("now", []), lit("2001-01-01T00:00:00Z", "datetime")]);
    const counted = { aggregations: [{ name: "n", expr: call("count", []) }] };
    const { cache } = server.services.pipeline;
    const written = await admin.ok(questionRoutes.create, {
      body: {
        name: "By hand",
        collectionId: ROOT_COLLECTION_ID,
        query: handWritten("SELECT amount, random() AS r FROM entries"),
      },
    });
    await runResult(admin, runRoutes.question, { params: { id: written.id }, body: {} });
    const timed = await admin.ok(questionRoutes.create, {
      body: {
        name: "With the time now",
        collectionId: ROOT_COLLECTION_ID,
        query: query({ custom: [{ name: "at", expr: call("now", []) }] }),
      },
    });
    const { person } = await limited(later);
    const moving: [Query, TestClient][] = [
      [handWritten("SELECT random() AS r"), admin],
      [handWritten("SELECT * FROM entries USING SAMPLE 1"), admin],
      [{ ...query(counted), source: { type: "question", questionId: written.id } }, admin],
      [query({ ...counted, filters: [later] }), admin],
      [{ ...query(counted), source: { type: "question", questionId: timed.id } }, admin],
      // The time now of a row policy is the engine's: nothing in the statement says it moved.
      [query(counted), person],
    ];
    for (const [asked, who] of moving) {
      expect.soft((await ask(asked, who)).ran).toBeGreaterThan(0);
      expect.soft((await ask(asked, who)).ran, JSON.stringify(asked)).toBeGreaterThan(0);
    }
    expect(cache.memoryBytes).toBe(0);
    // The same question without it is.
    await ask(query(counted));
    expect((await ask(query(counted))).ran).toBe(0);
  });

  it("goes by the source's lifetime where it can move by itself, and by the copy where it cannot", async () => {
    await changeSource(admin, source, { cacheTtlSeconds: 60 });
    const asked = handWritten("SELECT random() AS r");
    await ask(asked);
    expect(await ask(asked)).toMatchObject({ ran: 0, result: { fromCache: true } });
    await ask();
    server.clock.advance(61_000);
    expect((await ask(asked)).ran).toBe(1);
    expect(await ask()).toMatchObject({ ran: 0, result: { fromCache: false } });
    // Nor does a lifetime carry it past its copy.
    await sync();
    expect((await ask(asked)).ran).toBe(1);
  });

  it("is computed again by nobody as its month ends, and is gone after it", async () => {
    await ask();
    const month = COPY_ANSWER_SECONDS * 1000;
    server.clock.advance(month - 1000);
    const back = server.client();
    await back.ok(authRoutes.signIn, {
      body: { email: "admin@example.com", password: "correct horse" },
    });
    expect((await ask(total(), back)).ran).toBe(0);
    expect(server.services.pipeline.refreshing.size).toBe(0);
    server.clock.advance(1000);
    expect((await ask(total(), back)).ran).toBe(1);
  });

  it("is not kept when another copy is published after it was looked up", async () => {
    await changeSource(admin, source, { statementLimit: 1 });
    const gate = opening();
    engine.hold = gate.promise;
    const holding = ask(handWritten("SELECT 1 AS held"));
    await waitFor(() => engine.statements === 1);
    const waiting = ask();
    await waitFor(() => server.services.pipeline.gate.waiting(`source:${source}`) === 1);
    service.rows.push({ id: 3, amount: 5 });
    await sync();
    gate.open();
    await holding;
    expect((await waiting).rows).toEqual([{ total: 35 }]);
    expect(server.services.pipeline.cache.memoryBytes).toBe(0);
    expect(await ask()).toMatchObject(totalOf(35, 1));
  });

  it.each(["an older", "a newer"])(
    "is not kept by a server that reads %s copy than its key names",
    async (which) => {
      const { db } = server.services;
      const copies = async () => (await db.select().from(syncedCopies))[0];
      const before = await copies();
      if (which === "a newer") {
        service.rows.push({ id: 3, amount: 5 });
        await sync();
      }
      // The server opens its copy, and the database then names another it takes for no newer one.
      const opened = await ask(handWritten("SELECT 1 AS opened"));
      expect(opened.ran).toBe(1);
      let named = before;
      if (which === "an older") {
        service.rows.push({ id: 3, amount: 5 });
        await sync();
        named = await copies();
      }
      const generation = Number(before?.generation);
      if (which === "an older") {
        // Its pool still reads the copy before.
        await db.update(syncedCopies).set({ file: before?.file, generation: generation + 9 });
        await ask(handWritten("SELECT 2 AS opened"));
      }
      await db.update(syncedCopies).set({ file: named?.file, generation });
      const read = which === "a newer" ? 35 : 30;
      expect(await ask()).toMatchObject(totalOf(read, 1));
      expect(await ask()).toMatchObject(totalOf(read, 1));
      expect(server.services.pipeline.cache.memoryBytes).toBe(0);
    },
  );

  it("leaves a server's memory with its copy", async () => {
    const { cache } = server.services.pipeline;
    await ask();
    const one = cache.memoryBytes;
    await ask(query({ aggregations: [{ name: "n", expr: call("count", []) }] }));
    expect(cache.memoryBytes).toBeGreaterThan(one);
    await sync();
    await ask();
    expect(cache.memoryBytes).toBe(one);
  });
});

it("is not kept where the server keeps nothing", async () => {
  await start({ NOVI_QUERY_CACHE_MB: "0" });
  try {
    expect((await ask()).ran).toBe(1);
    expect((await ask()).ran).toBe(1);
  } finally {
    await stop();
  }
});

it("gives way in memory to what was used since, whatever its lifetime, and to nothing older", () => {
  const text = "a".repeat(1000);
  const result = {
    collected: {
      columns: [
        { name: "a", databaseType: "text", baseType: "string", encoding: "string", data: [text] },
      ],
      rowCount: 1,
      truncated: false,
      bytes: 1000,
    },
    durationMs: 1,
    computedAt: 0,
  } as unknown as CachedResult;
  // Room for three.
  const each = ENTRY_BYTES + COLUMN_BYTES + 2 * "atext".length + 2 * text.length + 16;
  const store = new MemoryResultStore(3 * each, each);
  const meta = { id: "", datasourceId: "a", metadataGeneration: 2, questionId: undefined };
  const month = { ...meta, expiresAt: COPY_ANSWER_SECONDS * 1000 };
  store.keep("minute", result, { ...meta, datasourceId: "b", expiresAt: 60_000 });
  store.keep("copy 1", result, month);
  store.keep("copy 2", result, month);
  expect(store.peek("minute", 1)).toBeDefined();
  store.keep("copy 3", result, month);
  const kept = () =>
    ["minute", "copy 1", "copy 2", "copy 3", "late"].filter((key) => store.peek(key, 1));
  expect(kept()).toEqual(["minute", "copy 2", "copy 3"]);
  // One that comes late from the copy before takes nobody's room.
  store.keep("late", result, { ...month, metadataGeneration: 1 });
  expect(kept()).toEqual(["minute", "copy 2", "copy 3"]);
});
