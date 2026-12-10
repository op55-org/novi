import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { isNoviError, type Json } from "@novi/core";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  type Connection,
  type CopyDeclaration,
  createConnectContext,
  type DriverValue,
  type IntrospectedTable,
  parseDeclaration,
  runPass,
  type SyncedTable,
  syncedDriver,
  WorkingCopy,
} from "../src/index.ts";
import { Feed, feedKind } from "./support/feed-kind.ts";
import { closeNetwork } from "./support/no-network.ts";
import { TEST_RUN } from "./support/run-id.ts";

// The feed has no network; nothing of a kind's may open a connection.
afterAll(closeNetwork());

const root = mkdtempSync(join(tmpdir(), "novi-synced-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PEOPLE: SyncedTable = {
  name: "people",
  description: "Everyone",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "name", type: "text", description: "Full name" },
    { name: "born", type: "instant" },
    { name: "joined", type: "date" },
    { name: "score", type: "decimal", scale: 2 },
    { name: "ratio", type: "number" },
    { name: "active", type: "boolean" },
    { name: "team_id", type: "integer" },
    { name: "team_name", type: "text", lookup: { via: "team_id", column: "name" } },
  ],
  relations: [{ column: "team_id", table: "teams", references: "id" }],
};

const TEAMS: SyncedTable = {
  name: "teams",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
  ],
};

/** A published copy: what the server keeps between syncs. */
interface Published {
  file: string;
  declaration: CopyDeclaration;
  marks: Record<string, Json>;
}

let folder = "";
let feed = new Feed();
let published: Published | null = null;
let generation = 0;

beforeEach(() => {
  folder = mkdtempSync(join(root, "source-"));
  feed = new Feed();
  published = null;
  generation = 0;
});

const neverFetch = {
  fetch: () => Promise.reject(new Error("The feed has no network.")),
};

/** The working file of the sync in hand. */
const workingFile = () => join(folder, `work-${generation + 1}.duckdb`);

/** One pass into the working copy; when it finishes, publishes it as the server does. */
async function pass(options: { signal?: AbortSignal; now?: () => number; until?: number } = {}) {
  const working = workingFile();
  const copy = await WorkingCopy.open({
    file: working,
    base: published,
    tempDirectory: folder,
  });
  const connection = await feedKind(feed).connect({ account: "a", token: "right" }, neverFetch);
  try {
    const end = await runPass({
      connection,
      copy,
      signal: options.signal ?? new AbortController().signal,
      until: options.until ?? Number.POSITIVE_INFINITY,
      ...(options.now ? { now: options.now } : {}),
    });
    if (!end.finished) {
      copy.close();
      return end;
    }
    const marks = copy.marks();
    const declaration = await copy.finish();
    generation++;
    const file = join(folder, `copy-${generation}.duckdb`);
    await rename(working, file);
    writeFileSync(`${file}.json`, JSON.stringify(declaration));
    published = { file, declaration, marks };
    return end;
  } finally {
    await connection.close();
  }
}

/** The synced engine over the published copy (or none), as the server opens it. */
async function open(copy: Published | null = published): Promise<Connection> {
  return syncedDriver(feedKind(feed)).connect(
    { account: "a", token: "right" },
    {
      ...createConnectContext(),
      synced: {
        copy: copy === null ? null : { file: copy.file, declaration: copy.declaration },
        service: neverFetch,
      },
    },
  );
}

async function rows(connection: Connection, text: string): Promise<DriverValue[][]> {
  const handle = await connection.run(
    { kind: "sql", text, params: [], kinds: [] },
    { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 30_000 },
  );
  const out: DriverValue[][] = [];
  for await (const batch of handle.batches) out.push(...batch);
  return out;
}

async function query(text: string): Promise<DriverValue[][]> {
  const connection = await open();
  try {
    return await rows(connection, text);
  } finally {
    await connection.close();
  }
}

function seed() {
  feed.declare(TEAMS);
  feed.declare(PEOPLE);
  feed.put("teams", { id: 1, name: "Ops" }, { id: 2, name: "Sales" });
  feed.put(
    "people",
    {
      id: 1,
      name: "Ann",
      born: "1990-05-01T08:30:00.125-07:00",
      joined: "2020-01-02",
      score: "12345678901234567890.25",
      ratio: 0.1,
      active: true,
      team_id: 1,
    },
    { id: 2, name: "Bo", born: 0, joined: null, score: 1.5, ratio: 2, active: false, team_id: 2 },
    { id: 3, name: "Cy", team_id: 9 },
  );
}

describe("a first sync", () => {
  it("copies every table with its types, keys, relations, and looked-up names", async () => {
    seed();
    const end = await pass();
    expect(end).toMatchObject({ finished: true, rows: 5, tablesRead: 2 });
    expect(await query("SELECT * FROM people ORDER BY id")).toEqual([
      [
        1n,
        "Ann",
        "1990-05-01 15:30:00.125+00",
        "2020-01-02",
        "12345678901234567890.25",
        0.1,
        true,
        1n,
        "Ops",
      ],
      [2n, "Bo", "1970-01-01 00:00:00+00", null, "1.50", 2, false, 2n, "Sales"],
      [3n, "Cy", null, null, null, null, null, 9n, null],
    ]);
    const connection = await open();
    try {
      const tables: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) tables.push(...page);
      const people = tables.find((table) => table.name === "people");
      expect(people).toMatchObject({
        schema: null,
        kind: "table",
        description: "Everyone",
        foreignKeys: [
          {
            column: "team_id",
            references: { schema: null, table: "teams", column: "id" },
            enforced: false,
          },
        ],
      });
      expect(people?.columns.filter((column) => column.primaryKey).map((c) => c.name)).toEqual([
        "id",
      ]);
      expect(people?.columns.find((column) => column.name === "name")?.description).toBe(
        "Full name",
      );
      expect(people?.columns.find((column) => column.name === "born")).toMatchObject({
        baseType: "datetime",
        temporalStorage: "instant",
      });
    } finally {
      await connection.close();
    }
    // What only the sync used is gone from the copy.
    expect(
      await query("SELECT count(*) FROM duckdb_schemas() WHERE schema_name = 'novi_sync'"),
    ).toEqual([[0n]]);
    expect(parseDeclaration(readFileSync(`${published?.file}.json`, "utf8")).tables).toHaveLength(
      2,
    );
  });

  it("refuses questions until a copy is published, and tests the service", async () => {
    const connection = await open(null);
    try {
      await expect(rows(connection, "SELECT 1")).rejects.toMatchObject({
        code: "datasource-unavailable",
      });
      const pages: IntrospectedTable[][] = [];
      for await (const page of connection.introspect()) pages.push(page);
      expect(pages).toEqual([]);
      await expect(connection.test()).resolves.toEqual({ version: "Feed 1" });
    } finally {
      await connection.close();
    }
    const wrong = await syncedDriver(feedKind(feed)).connect(
      { account: "a", token: "wrong" },
      { ...createConnectContext(), synced: { copy: null, service: neverFetch } },
    );
    await expect(wrong.test()).rejects.toThrow("refused the token");
  });

  it("names the table and column of a value its type cannot hold", async () => {
    feed.declare(PEOPLE);
    feed.put("people", { id: 1, born: "2020-01-01T10:00:00" });
    await expect(pass()).rejects.toThrow(/born in people is not a time with its offset/);
    feed = new Feed();
    feed.declare(PEOPLE);
    feed.put("people", { id: 1.5 });
    await expect(pass()).rejects.toThrow(/id in people is not a whole number/);
  });
});

describe("a sync after the first", () => {
  it("reads only what changed, deletes what is gone, and keeps the last copy whole meanwhile", async () => {
    seed();
    await pass();
    const before = published;
    feed.pulls.clear();
    feed.pages = 0;
    feed.put("people", { id: 2, name: "Bo B", team_id: 1 });
    feed.remove("people", { id: 3 });
    feed.put("teams", { id: 1, name: "Operations" });
    // A question on the published copy, open while the sync writes the next.
    const reader = await open(before);
    try {
      await pass();
      expect(await rows(reader, "SELECT id, name FROM people ORDER BY id")).toEqual([
        [1n, "Ann"],
        [2n, "Bo"],
        [3n, "Cy"],
      ]);
    } finally {
      await reader.close();
    }
    // Two changes to people and one to teams: two pages, not the tables again.
    expect(feed.pages).toBe(2);
    expect(await query("SELECT id, name, team_name FROM people ORDER BY id")).toEqual([
      [1n, "Ann", "Operations"],
      [2n, "Bo B", "Operations"],
    ]);
  });

  it("drops a column the service no longer has, and reads a table in full when one is added", async () => {
    seed();
    await pass();
    feed.pulls.clear();
    feed.declare({
      ...PEOPLE,
      columns: [
        ...PEOPLE.columns.filter((column) => column.name !== "ratio"),
        { name: "level", type: "integer" },
      ],
    });
    feed.put("people", { id: 1, name: "Ann", level: 3, team_id: 1 });
    await pass();
    expect(feed.pulls.get("people")).toBe(1);
    expect(feed.pulls.get("teams")).toBe(1);
    const columns = await query(
      "SELECT column_name FROM duckdb_columns() WHERE table_name = 'people' ORDER BY column_index",
    );
    expect(columns.flat()).not.toContain("ratio");
    expect(columns.flat()).toContain("level");
    expect(await query("SELECT id, level FROM people ORDER BY id")).toEqual([
      [1n, 3n],
      [2n, null],
      [3n, null],
    ]);
  });

  it("removes rows whose keys a sweep no longer lists, and rows whose owner is gone", async () => {
    feed.declare({ ...TEAMS, name: "items" }, "sweep");
    feed.declare({
      name: "notes",
      key: ["item_id", "n"],
      columns: [
        { name: "item_id", type: "integer" },
        { name: "n", type: "integer" },
        { name: "text", type: "text" },
      ],
      relations: [{ column: "item_id", table: "items", references: "id", owner: true }],
    });
    feed.put("items", { id: 1, name: "a" }, { id: 2, name: "b" }, { id: 3, name: "c" });
    feed.put("notes", { item_id: 1, n: 1, text: "x" }, { item_id: 2, n: 1, text: "y" });
    await pass();
    // The service drops item 2 without saying so, and changes item 3.
    feed.remove("items", { id: 2 });
    feed.put("items", { id: 3, name: "c2" });
    await pass();
    expect(await query("SELECT id, name FROM items ORDER BY id")).toEqual([
      [1n, "a"],
      [3n, "c2"],
    ]);
    // Item 2's note went with it, though the notes were not read again.
    expect(await query("SELECT item_id, text FROM notes ORDER BY item_id")).toEqual([[1n, "x"]]);
  });

  it("keeps the last row of a key a full read gives twice", async () => {
    feed.declare(TEAMS, "full");
    feed.put("teams", { id: 1, name: "One" }, { id: 2, name: "Two" });
    await pass();
    const working = workingFile();
    const copy = await WorkingCopy.open({ file: working, base: published, tempDirectory: folder });
    try {
      await copy.start(TEAMS);
      await copy.begin("teams", { kind: "table" });
      await copy.write("teams", {
        rows: [
          { id: 1, name: "Old" },
          { id: 1, name: "New" },
        ],
        resume: 1,
      });
      await copy.write("teams", { rows: [{ id: 2, name: "Two" }], resume: 2 });
      await copy.end("teams", { mark: null });
      const declaration = await copy.finish();
      generation++;
      published = { file: working.replace("work-", "copy-"), declaration, marks: {} };
      await rename(working, published.file);
    } finally {
      copy.close();
    }
    expect(await query("SELECT id, name FROM teams ORDER BY id")).toEqual([
      [1n, "New"],
      [2n, "Two"],
    ]);
  });

  it("replaces a slice from a value on and keeps the rows before it", async () => {
    feed.declare(
      {
        name: "days",
        key: ["day", "board"],
        columns: [
          { name: "day", type: "date" },
          { name: "board", type: "text" },
          { name: "count", type: "integer" },
        ],
      },
      "from",
      "day",
    );
    feed.put(
      "days",
      { day: "2026-01-01", board: "a", count: 1 },
      { day: "2026-01-02", board: "a", count: 2 },
      { day: "2026-01-02", board: "b", count: 5 },
    );
    await pass();
    // The second day is read again: its counts change, and a board no longer has rows.
    const table = feed.tables.get("days");
    table?.rows.delete(JSON.stringify(["2026-01-02", "b"]));
    feed.put(
      "days",
      { day: "2026-01-02", board: "a", count: 7 },
      { day: "2026-01-03", board: "a", count: 1 },
    );
    await pass();
    expect(
      await query("SELECT CAST(day AS VARCHAR), board, count FROM days ORDER BY 1, 2"),
    ).toEqual([
      ["2026-01-01", "a", 1n],
      ["2026-01-02", "a", 7n],
      ["2026-01-03", "a", 1n],
    ]);
  });

  it("adds the columns an open table's items bring, and a full read keeps only those found", async () => {
    feed.declare(
      { name: "items", key: ["pk"], columns: [{ name: "pk", type: "text" }], openColumns: true },
      "full",
    );
    feed.put(
      "items",
      { pk: "a", size: 1 },
      { pk: "b", colour: "red" },
      { pk: "c", size: 2.5, tags: ["x"] },
    );
    await pass();
    expect(
      await query("SELECT pk, size, colour, CAST(tags AS VARCHAR) FROM items ORDER BY pk"),
    ).toEqual([
      ["a", 1, null, null],
      ["b", null, "red", null],
      ["c", 2.5, null, '["x"]'],
    ]);
    expect(
      published?.declaration.tables[0]?.columns.map((column) => [column.name, column.type]),
    ).toEqual([
      ["pk", "text"],
      ["size", "number"],
      ["colour", "text"],
      ["tags", "json"],
    ]);
  });
});

describe("a sync that stops", () => {
  it("goes on from the last batch written after it was stopped", async () => {
    seed();
    feed.put("people", { id: 4, name: "Di" }, { id: 5, name: "Ed" });
    const stop = new AbortController();
    let batches = 0;
    const copy = await WorkingCopy.open({ file: workingFile(), base: null, tempDirectory: folder });
    const connection = await feedKind(feed).connect({ account: "a", token: "right" }, neverFetch);
    const end = await runPass({
      connection,
      copy,
      signal: stop.signal,
      until: Number.POSITIVE_INFINITY,
      progress: () => {
        batches++;
        // Stopped after the third report: the first table read, and the next begun.
        if (batches === 4) stop.abort();
      },
    });
    copy.close();
    expect(end).toMatchObject({ finished: false, stoppedBy: "stopped" });
    const pagesBefore = feed.pages;
    const second = await pass();
    expect(second).toMatchObject({ finished: true });
    // Five people in pages of two: three pages, of which the first was already written.
    expect(feed.pages - pagesBefore).toBeLessThan(4);
    expect(await query("SELECT count(*), count(DISTINCT id) FROM people")).toEqual([[5n, 5n]]);
  });

  it("stops when its time is up, between batches, and goes on in the next pass", async () => {
    seed();
    let clock = 0;
    const first = await pass({
      until: 1,
      now: () => {
        // Time passes once the first batch is written.
        return clock++ > 2 ? 10 : 0;
      },
    });
    expect(first).toMatchObject({ finished: false, stoppedBy: "time-limit" });
    expect(await pass()).toMatchObject({ finished: true, rows: 5 });
    expect(await query("SELECT count(*) FROM people")).toEqual([[3n]]);
  });

  it("stops where the service asks it to wait, and says for how long", async () => {
    seed();
    feed.throttleAt = { page: 2, seconds: 90 };
    const first = await pass();
    expect(first).toMatchObject({ finished: false, stoppedBy: "throttled", retryAfterMs: 90_000 });
    expect(await pass()).toMatchObject({ finished: true });
    expect(await query("SELECT count(*) FROM people")).toEqual([[3n]]);
  });

  it("keeps the published copy when a sync fails", async () => {
    seed();
    await pass();
    const before = published;
    feed.put("people", { id: 7, name: "Gil" });
    feed.failAt = { page: feed.pages + 1, error: new Error("The feed broke.") };
    await expect(pass()).rejects.toThrow("The feed broke.");
    expect(published).toBe(before);
    expect(await query("SELECT count(*) FROM people")).toEqual([[3n]]);
    // What SQL can read of the server's settings names nothing of its user's home.
    expect(
      await query(
        "SELECT current_setting('home_directory'), current_setting('secret_directory'), current_setting('allow_persistent_secrets')",
      ),
    ).toEqual([["/nonexistent", "/nonexistent/secrets", false]]);
  });
});

describe("questions on a copy", () => {
  it("say to start the copy over when the copy is missing or damaged, never to check a path", async () => {
    seed();
    await pass();
    const copy = published;
    if (copy === null) throw new Error("no copy");
    const said = async () => {
      const connection = await open(copy);
      try {
        return await rows(connection, "SELECT count(*) FROM people").then(
          () => "ran",
          (error: unknown) => (isNoviError(error) ? `${error.code}: ${error.message}` : "failed"),
        );
      } finally {
        await connection.close();
      }
    };
    const whole = readFileSync(copy.file);
    writeFileSync(copy.file, whole.subarray(0, 100));
    expect(await said()).toMatch(
      /^datasource-unavailable: This data source's copy is (damaged|missing or cannot be read)\. An administrator can start the copy over/,
    );
    writeFileSync(copy.file, Buffer.alloc(whole.length, 7));
    expect(await said()).toMatch(
      /^datasource-unavailable: This data source's copy is (damaged|missing)/,
    );
    rmSync(copy.file);
    const missing = await said();
    expect(missing).toMatch(
      /^datasource-unavailable: This data source's copy is missing or cannot be read/,
    );
    expect(missing).not.toMatch(/path|DuckDB file/);
  });

  it("read its own tables and nothing else on the server's disk", async () => {
    seed();
    await pass();
    // Another data source's copy, and a file beside it.
    const other = join(root, "other.duckdb");
    const instance = await DuckDBInstance.create(other);
    const setup = await instance.connect();
    await setup.run("CREATE OR REPLACE TABLE secrets AS SELECT 'hidden' AS word");
    setup.closeSync();
    instance.closeSync();
    writeFileSync(join(root, "notes.csv"), "word\nhidden\n");
    const refusals = [
      `SELECT * FROM '${other}'`,
      `SELECT * FROM read_csv('${join(root, "notes.csv")}')`,
      `SELECT * FROM read_text('/etc/hosts')`,
      `SELECT * FROM glob('${root}/*')`,
      `ATTACH '${other}' AS other`,
      "LOAD httpfs",
      "INSTALL httpfs",
      "SET enable_external_access = true",
      "COPY people TO '/tmp/people.csv'",
      "CREATE TABLE stolen AS SELECT 1",
    ];
    for (const text of refusals) {
      const outcome = await query(text).then(
        () => "ran",
        (error: unknown) => (isNoviError(error) ? error.code : "failed"),
      );
      expect([text, outcome]).toEqual([text, "invalid-query"]);
    }
    expect(await query("SELECT count(*) FROM people")).toEqual([[3n]]);
    // What SQL can read of the server's settings names nothing of its user's home.
    expect(
      await query(
        "SELECT current_setting('home_directory'), current_setting('secret_directory'), current_setting('allow_persistent_secrets')",
      ),
    ).toEqual([["/nonexistent", "/nonexistent/secrets", false]]);
  });
});
