import { channel } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { isNoviError, type Json } from "@novi/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Connection,
  type CopyDeclaration,
  type DriverValue,
  type IntrospectedTable,
  MAX_PARTS,
  type PullBatch,
  parseDeclaration,
  runPass,
  type SyncedTable,
  syncedDriver,
  WorkingCopy,
  widerType,
} from "../src/index.ts";
import { wholeDigitsOf } from "../src/synced/store.ts";
import { Feed, feedKind } from "./support/feed-kind.ts";
import { hosts } from "./support/hosts-within.ts";
import { contextFor } from "./support/languages.ts";
import { closeNetwork } from "./support/no-network.ts";
import { TEST_RUN } from "./support/run-id.ts";

// Its many copies are written and read within this process (`support/hosts-within.ts`).
vi.mock("node:child_process", async (original) =>
  (await import("./support/hosts-within.ts")).withHostsWithin(await original()),
);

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
    if (!end.finished) return end;
    const marks = await copy.marks();
    const declaration = await copy.finish();
    generation++;
    const file = join(folder, `copy-${generation}.duckdb`);
    await rename(working, file);
    writeFileSync(`${file}.json`, JSON.stringify(declaration));
    published = { file, declaration, marks };
    return end;
  } finally {
    await copy.close();
    await connection.close();
  }
}

/** The synced engine over the published copy (or none), as the server opens it. */
async function open(copy: Published | null = published): Promise<Connection> {
  return syncedDriver(feedKind(feed)).connect(
    { account: "a", token: "right" },
    {
      ...contextFor("duckdb"),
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
    { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 600_000 },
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

/**
 * Room for a test that writes several copies, each through an engine host of
 * its own: one to two seconds on an idle machine, and past the usual five
 * on a busy one.
 */
const SEVERAL_COPIES = { timeout: 30_000 };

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
      { account: "a", token: "wrong-token" },
      { ...contextFor("duckdb"), synced: { copy: null, service: neverFetch } },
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

  /** PEOPLE with `ratio` in other letters, and of the type a test gives it. */
  const inOtherLetters = (type: "number" | "text" = "number"): SyncedTable => ({
    ...PEOPLE,
    columns: PEOPLE.columns.map((column) =>
      column.name === "ratio" ? { name: "Ratio", type } : column,
    ),
  });
  const ratios = async () => {
    const columns = await query(
      "SELECT column_name FROM duckdb_columns() WHERE table_name = 'people' ORDER BY column_index",
    );
    return {
      columns: columns.flat(),
      rows: await query('SELECT id, "Ratio" FROM people ORDER BY id'),
    };
  };

  it("renames a column whose letters alone changed case, keeping its rows and its place", async () => {
    seed();
    await pass();
    const names = PEOPLE.columns.map((column) => column.name);
    expect((await ratios()).columns).toEqual(names);
    feed.declare(inOtherLetters());
    // Only this row is sent again. The others were written under the name as it was.
    feed.put("people", { id: 2, name: "Bo", Ratio: 5, team_id: 2 });
    await pass();
    expect(await ratios()).toEqual({
      columns: names.map((name) => (name === "ratio" ? "Ratio" : name)),
      rows: [
        [1n, 0.1],
        [2n, 5],
        [3n, null],
      ],
    });
    feed.declare(PEOPLE);
    await pass();
    expect((await ratios()).columns).toEqual(names);
  });

  it("reads a table again when a column changes its type with its letters", async () => {
    seed();
    await pass();
    feed.declare(inOtherLetters("text"));
    feed.put(
      "people",
      { id: 1, name: "Ann", Ratio: "a tenth" },
      { id: 2, name: "Bo", Ratio: "two" },
      { id: 3, name: "Cy" },
    );
    await pass();
    expect((await ratios()).rows).toEqual([
      [1n, "a tenth"],
      [2n, "two"],
      [3n, null],
    ]);
  });

  it("starts an unfinished read over when a column's letters change case under it", async () => {
    seed();
    await pass();
    // A new column asks for the whole table again. That read stops after its first page.
    const levelled = (table: SyncedTable): SyncedTable => ({
      ...table,
      columns: [...table.columns, { name: "level", type: "integer" }],
    });
    feed.declare(levelled(PEOPLE));
    feed.throttleAt = { page: feed.pages + 2, seconds: 90 };
    expect(await pass()).toMatchObject({ finished: false, stoppedBy: "throttled" });
    feed.declare(levelled(inOtherLetters()));
    feed.put(
      "people",
      { id: 1, name: "Ann", Ratio: 1, level: 1 },
      { id: 2, name: "Bo", Ratio: 2, level: 2 },
      { id: 3, name: "Cy", Ratio: 3, level: 3 },
    );
    expect(await pass()).toMatchObject({ finished: true });
    expect((await ratios()).rows).toEqual([
      [1n, 1],
      [2n, 2],
      [3n, 3],
    ]);
  });

  it.each([false, true])(
    "refuses an inexact relation before refresh and keeps the published copy (owner %s)",
    async (owner) => {
      feed.declare(TEAMS);
      feed.declare({
        ...PEOPLE,
        relations: [{ column: "team_id", table: "teams", references: "id", owner }],
      });
      feed.put("teams", { id: "9007199254740992", name: "Neighbour" }, { id: 1, name: "One" });
      feed.put("people", { id: 1, team_id: 1 }, { id: 2, team_id: "9007199254740993" });
      await pass();
      const read = () => query("SELECT id, team_name FROM people ORDER BY id");
      const expected = owner
        ? [[1n, "One"]]
        : [
            [1n, "One"],
            [2n, null],
          ];
      expect(await read()).toEqual(expected);
      feed.declare({
        ...TEAMS,
        columns: [
          { name: "id", type: "number" },
          { name: "name", type: "text" },
        ],
      });
      feed.pulls.clear();
      await expect(pass()).rejects.toThrow(/people.*team_id.*BIGINT.*teams.*id.*DOUBLE/);
      expect(feed.pulls.size).toBe(0);
      expect(generation).toBe(1);
      expect(await read()).toEqual(expected);
    },
  );

  it.each([false, true])(
    "rejects a key widened during the pull before publishing either attempt (owner %s)",
    async (owner) => {
      feed.pageSize = 1;
      feed.declare(TEAMS);
      feed.declare(
        {
          ...PEOPLE,
          openColumns: true,
          relations: [{ column: "team_id", table: "teams", references: "id", owner }],
        },
        "full",
      );
      feed.put("teams", { id: 1, name: "One" });
      feed.put("people", { id: 1, team_id: 1 }, { id: 2, team_id: 2 });
      await pass();
      const before = published;
      const read = () => query("SELECT id, team_id, team_name FROM people ORDER BY id");
      const rows = owner
        ? [[1n, 1n, "One"]]
        : [
            [1n, 1n, "One"],
            [2n, 2n, null],
          ];
      expect(await read()).toEqual(rows);
      feed.put("people", { id: 2, team_id: 2.5 });
      for (let attempt = 0; attempt < 2; attempt++) {
        feed.pulls.clear();
        await expect(pass()).rejects.toThrow(/people.*team_id.*DOUBLE.*teams.*id.*BIGINT/);
        // Each attempt starts from the published generation. A failed
        // working file must not supply the widened declaration on retry.
        rmSync(workingFile(), { force: true });
        expect(feed.pulls.get("people")).toBeGreaterThan(0);
        expect(generation).toBe(1);
        expect(published).toBe(before);
        expect(await read()).toEqual(rows);
      }
    },
  );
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
      await copy.close();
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

describe("a full read of items of several shapes", () => {
  const THINGS: SyncedTable = {
    name: "things",
    key: ["pk"],
    columns: [{ name: "pk", type: "text" }],
    openColumns: true,
  };

  it("keeps what it finds each time: a column no row holds goes, and types follow the rows read", async () => {
    feed.declare(THINGS, "full");
    feed.put("things", { pk: "a", size: 1, note: "x" }, { pk: "b", size: "large" });
    await pass();
    expect(await query("SELECT pk, size, note FROM things ORDER BY pk")).toEqual([
      ["a", "1", "x"],
      ["b", "large", null],
    ]);
    // The note is gone from every item, and every size is a number again.
    feed.put("things", { pk: "a", size: 1 }, { pk: "b", size: 3 });
    await pass();
    expect(await query("SELECT pk, size FROM things ORDER BY pk")).toEqual([
      ["a", 1n],
      ["b", 3n],
    ]);
    expect(published?.declaration.tables[0]?.columns.map((column) => column.name)).toEqual([
      "pk",
      "size",
    ]);
  });

  it("never narrows a column its rows widened, when a pull goes on knowing less", async () => {
    feed.declare(THINGS, "full");
    feed.put(
      "things",
      { pk: "a", v: "one" },
      { pk: "b", v: "two" },
      { pk: "c", v: 3 },
      { pk: "d", v: 4 },
    );
    // The first pass writes a page of text, and stops; the next meets only numbers.
    let clock = 0;
    const first = await pass({ until: 1, now: () => (clock++ > 0 ? 10 : 0) });
    expect(first).toMatchObject({ finished: false, stoppedBy: "time-limit" });
    expect(await pass()).toMatchObject({ finished: true });
    expect(await query("SELECT pk, v FROM things ORDER BY pk")).toEqual([
      ["a", "one"],
      ["b", "two"],
      ["c", "3"],
      ["d", "4"],
    ]);
  });

  it(
    "splits a table into one for each value of a column, each with the columns its rows hold",
    SEVERAL_COPIES,
    async () => {
      feed.declare({ ...THINGS, splitBy: "kind" }, "full");
      feed.pageSize = 10;
      feed.put(
        "things",
        { pk: "a", kind: "cat", lives: 9 },
        { pk: "b", kind: "dog", barks: true },
        { pk: "c", kind: "cat", lives: 7, name: "Tom" },
        { pk: "d", colour: "red" },
      );
      await pass();
      const tables = published?.declaration.tables ?? [];
      expect(
        tables.map((table) => [
          table.name,
          table.partOf,
          table.columns.map((column) => column.name),
        ]),
      ).toEqual([
        ["things cat", "things", ["pk", "lives", "name"]],
        ["things dog", "things", ["pk", "barks"]],
        ["things without kind", "things", ["pk", "colour"]],
      ]);
      expect(tables[0]?.description).toBe("The rows of things whose kind is cat.");
      expect(await query('SELECT pk, lives, name FROM "things cat" ORDER BY pk')).toEqual([
        ["a", 9n, null],
        ["c", 7n, "Tom"],
      ]);
      expect(await query('SELECT pk, barks FROM "things dog"')).toEqual([["b", true]]);
      // The table itself is kept only as its parts.
      await expect(query("SELECT * FROM things")).rejects.toThrow();

      // The dogs are gone and a bird came: its part is made, theirs dropped, the cats' kept.
      feed.remove("things", { pk: "b" });
      feed.put("things", { pk: "e", kind: "bird", wings: 2 });
      await pass();
      expect(published?.declaration.tables.map((table) => table.name).sort()).toEqual([
        "things bird",
        "things cat",
        "things without kind",
      ]);
      expect(await query('SELECT pk, wings FROM "things bird"')).toEqual([["e", 2n]]);
      await expect(query('SELECT * FROM "things dog"')).rejects.toThrow();

      // Split no longer: one table with every column, and no parts.
      feed.declare(THINGS, "full");
      await pass();
      expect(published?.declaration.tables.map((table) => table.name)).toEqual(["things"]);
      expect(await query("SELECT count(*), count(kind), count(lives) FROM things")).toEqual([
        [4n, 3n, 2n],
      ]);
    },
  );

  it(
    "splits by the values as they are stored, a leading U+FEFF and all",
    SEVERAL_COPIES,
    async () => {
      feed.declare({ ...THINGS, splitBy: "kind" }, "full");
      feed.pageSize = 10;
      feed.put(
        "things",
        { pk: "a", kind: "cat", lives: 9 },
        { pk: "b", kind: "\uFEFFcat", colour: "red" },
        { pk: "c", kind: "cat", lives: 7 },
      );
      expect(await pass()).toMatchObject({ finished: true });
      const tables = published?.declaration.tables ?? [];
      expect(
        tables.map((table) => [table.name, table.columns.map((column) => column.name)]),
      ).toEqual([
        ["things cat", ["pk", "lives"]],
        ["things cat (2)", ["pk", "colour"]],
      ]);
      expect(await query('SELECT pk FROM "things cat" ORDER BY pk')).toEqual([["a"], ["c"]]);
      expect(await query('SELECT pk FROM "things cat (2)"')).toEqual([["b"]]);
    },
  );

  it("keeps a split table's parts from one pass to the next, and goes on with its read", async () => {
    feed.declare({ ...THINGS, splitBy: "kind" }, "full");
    feed.declare(TEAMS);
    feed.put(
      "things",
      { pk: "a", kind: "cat", lives: 9 },
      { pk: "b", kind: "dog", barks: true },
      { pk: "c", kind: "cat", lives: 7 },
    );
    feed.put("teams", { id: 1, name: "Ops" }, { id: 2, name: "Sales" }, { id: 3, name: "Hr" });
    // Passes that each end after a batch: the split read goes on, ends, and its parts stay while
    // the next table is read.
    let ended = { finished: false } as Awaited<ReturnType<typeof pass>>;
    for (let passes = 0; passes < 10 && !ended.finished; passes++) {
      let clock = 0;
      ended = await pass({ until: 1, now: () => (clock++ > 1 ? 10 : 0) });
    }
    expect(ended).toMatchObject({ finished: true });
    expect(published?.declaration.tables.map((table) => table.name).sort()).toEqual([
      "teams",
      "things cat",
      "things dog",
    ]);
    expect(await query('SELECT count(*) FROM "things cat"')).toEqual([[2n]]);
  });

  it(
    "keeps every row in a part, by its value, whatever the value looks like",
    SEVERAL_COPIES,
    async () => {
      feed.declare({ ...THINGS, splitBy: "kind" }, "full");
      feed.pageSize = 50;
      const long = "z".repeat(10_000);
      feed.put(
        "things",
        { pk: "a" },
        { pk: "b", kind: "without kind" },
        { pk: "c", kind: "" },
        { pk: "d", kind: "   " },
        { pk: "e", kind: "Orders" },
        { pk: "f", kind: "orders" },
        { pk: "g", kind: long },
        { pk: "h", kind: `${long}y` },
        { pk: "i", kind: "line\nbreak\ttab " },
      );
      await pass();
      const parts = () =>
        (published?.declaration.tables ?? []).map((table) => ({
          name: table.name,
          label: table.label ?? table.name,
          value: table.partValue,
        }));
      const first = parts();
      const shown = first.map((part) => part.label).sort();
      expect(shown).toEqual(
        [
          "things (blank)",
          "things (blank) (2)",
          "things line break tab",
          "things Orders",
          "things orders (2)",
          "things without kind",
          "things without kind (2)",
          `things ${"z".repeat(59)}…`,
          `things ${"z".repeat(59)}… (2)`,
        ].sort(),
      );
      // Names and labels are each told apart, bounded, and never end in a space.
      const lower = (list: string[]) => new Set(list.map((each) => each.toLowerCase())).size;
      expect(lower(first.map((part) => part.name))).toBe(9);
      expect(lower(shown)).toBe(9);
      for (const part of first) {
        expect(part.name).toBe(part.name.trim());
        expect(part.name.length).toBeLessThanOrEqual(80);
        expect(part.label.length).toBeLessThanOrEqual(80);
      }
      // Every row is in its own part: the one without a value, and the one whose value reads alike.
      const rowsOf = async (value: string | null) => {
        const part = first.find((each) => each.value === value);
        return part === undefined ? [] : await query(`SELECT pk FROM "${part.name}" ORDER BY pk`);
      };
      expect(await rowsOf(null)).toEqual([["a"]]);
      expect(await rowsOf("without kind")).toEqual([["b"]]);
      expect(await rowsOf("")).toEqual([["c"]]);
      expect(await rowsOf("   ")).toEqual([["d"]]);
      expect(first.find((part) => part.value?.startsWith("sha256:") === true)).toBeDefined();

      // The next read keeps each part's name by its value, though the labels around it change.
      for (const pk of ["a", "c", "e"]) feed.remove("things", { pk });
      await pass();
      const second = parts();
      for (const part of second) {
        expect(part.name).toBe(first.find((each) => each.value === part.value)?.name);
      }
      expect(second).toHaveLength(6);
      expect(second.map((part) => part.value)).not.toContain(null);
      expect(
        await query(`SELECT pk FROM "${second.find((each) => each.value === "orders")?.name}"`),
      ).toEqual([["f"]]);
    },
  );

  it("refuses to split a table into more parts than it keeps, naming the table and the column", async () => {
    feed.declare({ ...THINGS, splitBy: "serial" }, "full");
    feed.pageSize = 50;
    feed.put(
      "things",
      ...Array.from({ length: MAX_PARTS + 1 }, (_, index) => ({ pk: `p${index}`, serial: index })),
    );
    await expect(pass()).rejects.toThrow(
      /Splitting things by serial would make more than 100 tables, so the sync stopped/,
    );
  });

  it("is refused a split by its key, as a kind's mistake", async () => {
    feed.declare({ ...THINGS, splitBy: "pk" }, "full");
    feed.put("things", { pk: "a" });
    await expect(pass()).rejects.toThrow(/is split by "pk", which is part of its key/);
  });

  it("keeps a decimal widened to text as the service gave it, without its scale's zeros", async () => {
    const copy = await WorkingCopy.open({ file: workingFile(), base: null, tempDirectory: folder });
    try {
      await copy.declare([THINGS]);
      await copy.start(THINGS);
      await copy.begin("things", { kind: "rows" });
      await copy.write("things", {
        rows: [
          { pk: "a", amount: "12.5" },
          { pk: "b", amount: "3.25" },
          { pk: "c", amount: "40" },
        ],
        columns: [{ name: "amount", type: "decimal", scale: 2 }],
        resume: 1,
      });
      await copy.write("things", {
        rows: [{ pk: "d", amount: "lots" }],
        columns: [{ name: "amount", type: "text" }],
        resume: 2,
      });
      // Told of a narrower type later, it keeps the wider.
      await copy.write("things", {
        rows: [{ pk: "e", amount: "7" }],
        columns: [{ name: "amount", type: "integer" }],
        resume: 3,
      });
      await copy.end("things", { mark: null });
      const declaration = await copy.finish();
      expect(declaration.tables[0]?.columns).toEqual([
        { name: "pk", type: "text" },
        { name: "amount", type: "text" },
      ]);
    } finally {
      await copy.close();
    }
    const instance = await DuckDBInstance.create(workingFile(), { access_mode: "READ_ONLY" });
    const connection = await instance.connect();
    try {
      expect(
        (await connection.runAndReadAll("SELECT pk, amount FROM things ORDER BY pk")).getRowsJson(),
      ).toEqual([
        ["a", "12.5"],
        ["b", "3.25"],
        ["c", "40"],
        ["d", "lots"],
        ["e", "7"],
      ]);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  });
});

describe("a column's type as batches widen it", () => {
  const THINGS: SyncedTable = {
    name: "things",
    key: ["pk"],
    columns: [{ name: "pk", type: "text" }],
    openColumns: true,
  };

  /** Writes `batches` into one open table read in full, and reads back its columns and rows. */
  async function written(batches: Omit<PullBatch, "resume">[]) {
    const own = mkdtempSync(join(root, "widened-"));
    const file = join(own, "work-1.duckdb");
    const copy = await WorkingCopy.open({ file, base: null, tempDirectory: own });
    let declaration: CopyDeclaration;
    try {
      await copy.declare([THINGS]);
      await copy.start(THINGS);
      await copy.begin("things", { kind: "table" });
      for (const [index, batch] of batches.entries()) {
        await copy.write("things", { ...batch, resume: index });
      }
      await copy.end("things", { mark: null });
      declaration = await copy.finish();
    } finally {
      await copy.close();
    }
    const instance = await DuckDBInstance.create(file, { access_mode: "READ_ONLY" });
    const connection = await instance.connect();
    try {
      const reader = await connection.runAndReadAll("SELECT * FROM things ORDER BY pk");
      return { columns: declaration.tables[0]?.columns ?? [], rows: reader.getRowsJson() };
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }

  it("is text, every value as written, where whole digits and scale together pass 38", async () => {
    const { columns, rows } = await written([
      {
        rows: [{ pk: "a", amount: "123456789012345678901234567890.25", big: "123456789012345678" }],
        columns: [
          { name: "amount", type: "decimal", scale: 2 },
          { name: "big", type: "integer" },
        ],
      },
      // What a kind that starts its reckoning over from the key says of the next rows.
      {
        rows: [{ pk: "b", amount: "0.123456789012345678901234567890", big: "0.1" }],
        columns: [
          { name: "amount", type: "decimal", scale: 30 },
          { name: "big", type: "decimal", scale: 25 },
        ],
      },
    ]);
    expect(columns).toEqual([
      { name: "pk", type: "text" },
      { name: "amount", type: "text" },
      { name: "big", type: "text" },
    ]);
    expect(rows).toEqual([
      ["a", "123456789012345678901234567890.25", "123456789012345678"],
      ["b", "0.123456789012345678901234567890", "0.1"],
    ]);
  });

  it("is a decimal of the larger scale where every value still fits", async () => {
    const { columns, rows } = await written([
      { rows: [{ pk: "a", v: "123456789012" }], columns: [{ name: "v", type: "integer" }] },
      { rows: [{ pk: "b", v: "0.25" }], columns: [{ name: "v", type: "decimal", scale: 26 }] },
    ]);
    expect(columns[1]).toEqual({ name: "v", type: "decimal", scale: 26 });
    expect(rows).toEqual([
      ["a", "123456789012.00000000000000000000000000"],
      ["b", "0.25000000000000000000000000"],
    ]);
  });

  it("holds whole numbers and doubles together as a double only while every whole number is exact in one", async () => {
    const { columns, rows } = await written([
      {
        rows: [{ pk: "a", exact: "999999999999999", past: "9007199254740993" }],
        columns: [
          { name: "exact", type: "integer" },
          { name: "past", type: "integer" },
        ],
      },
      {
        rows: [{ pk: "b", exact: 1.5, past: 1.5 }],
        columns: [
          { name: "exact", type: "number" },
          { name: "past", type: "number" },
        ],
      },
      // A double column given a whole number past what a double holds exactly: text.
      {
        rows: [{ pk: "c", exact: "1000000000000001" }],
        columns: [{ name: "exact", type: "integer" }],
      },
    ]);
    expect(columns.slice(1)).toEqual([
      { name: "exact", type: "text" },
      { name: "past", type: "text" },
    ]);
    expect(rows).toEqual([
      ["a", "999999999999999.0", "9007199254740993"],
      ["b", "1.5", "1.5"],
      ["c", "1000000000000001", null],
    ]);
  });

  it("follows these rules for any two types", () => {
    expect(widerType({ type: "integer" }, { type: "number" })).toEqual({ type: "text" });
    expect(widerType({ type: "integer", whole: 15 }, { type: "number" })).toEqual({
      type: "number",
    });
    expect(widerType({ type: "number" }, { type: "integer", whole: 16 })).toEqual({ type: "text" });
    expect(
      widerType({ type: "integer", whole: 18 }, { type: "decimal", scale: 20, whole: 0 }),
    ).toEqual({
      type: "decimal",
      scale: 20,
    });
    expect(
      widerType({ type: "integer", whole: 18 }, { type: "decimal", scale: 21, whole: 0 }),
    ).toEqual({
      type: "text",
    });
    expect(widerType({ type: "decimal", scale: 2 }, { type: "decimal", scale: 3 })).toEqual({
      type: "text",
    });
    expect(
      widerType({ type: "decimal", scale: 2, whole: 35 }, { type: "decimal", scale: 3, whole: 1 }),
    ).toEqual({
      type: "decimal",
      scale: 3,
    });
    expect(widerType({ type: "integer" }, { type: "integer" })).toEqual({ type: "integer" });
    expect(widerType({ type: "decimal", scale: 2 }, { type: "number" })).toEqual({ type: "text" });
    expect(widerType({ type: "boolean" }, { type: "integer" })).toEqual({ type: "text" });

    expect(wholeDigitsOf("-0012.50")).toBe(2);
    expect(wholeDigitsOf("1.5E+3")).toBe(4);
    expect(wholeDigitsOf("0.004")).toBe(0);
    expect(wholeDigitsOf("4e-1")).toBe(0);
    expect(wholeDigitsOf("1E+37")).toBe(38);
    expect(wholeDigitsOf(9007199254740993n)).toBe(16);
    expect(wholeDigitsOf(-120)).toBe(3);
    expect(wholeDigitsOf("lots")).toBeNull();
    expect(wholeDigitsOf(".")).toBeNull();
    expect(wholeDigitsOf(true)).toBeNull();
  });

  it("stops with words naming the table and column when a value fits no column's type, and ends the round", async () => {
    const fails = (value: string) =>
      written([
        { rows: [{ pk: "a", n: "7" }], columns: [{ name: "n", type: "integer" }] },
        { rows: [{ pk: "b", n: value }], columns: [{ name: "n", type: "integer" }] },
      ]).catch((thrown: unknown) => thrown);
    // Checked before DuckDB is asked.
    expect(await fails("seven")).toMatchObject({
      code: "datasource-unavailable",
      message:
        "A value of n in things is not a whole number, so the sync stopped. The service sent something Novi did not expect. The copy before is kept.",
      details: { discardWorking: true },
    });
    // Digits past what the column holds: DuckDB refuses, and the store says which value.
    expect(await fails("99999999999999999999")).toMatchObject({
      code: "datasource-unavailable",
      message:
        "A value of n in things does not fit the column, which holds whole numbers, so the sync stopped. The service sent something Novi did not expect. The copy before is kept.",
      details: { discardWorking: true },
    });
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
    await copy.close();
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

  it("read its own tables and nothing else on the server's disk", SEVERAL_COPIES, async () => {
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

describe("losing a copy's host", () => {
  // A process of its own, which is what is lost.
  beforeAll(() => {
    hosts.within = false;
  });
  afterAll(() => {
    hosts.within = true;
  });
  async function killAt(method: string, words: RegExp, work: () => Promise<unknown>) {
    const requests = channel("novi.engine.request");
    let killed = false;
    const watch = (event: unknown) => {
      const call = event as { pid: number; method: string };
      if (!killed && call.method === method) {
        killed = true;
        process.kill(call.pid, "SIGKILL");
      }
    };
    requests.subscribe(watch);
    try {
      await expect(work()).rejects.toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(words),
      });
      expect(killed).toBe(true);
    } finally {
      requests.unsubscribe(watch);
    }
  }
  it("fails the read and opens the same published file again", async () => {
    seed();
    await pass();
    const connection = await open();
    try {
      const read = () => rows(connection, "SELECT count(*) FROM people");
      await killAt("next", /engine was restarted/, read);
      expect(await read()).toEqual([[3n]]);
    } finally {
      await connection.close();
    }
  });
  it("never publishes a failed write and resumes in another process", async () => {
    seed();
    await pass();
    feed.put("people", { id: 4, name: "Di" });
    await killAt("write", /^The data could not be written.*Try again/, () => pass());
    expect(await query("SELECT count(*) FROM people")).toEqual([[3n]]);
    expect(await pass()).toMatchObject({ finished: true });
    expect(await query("SELECT count(*) FROM people")).toEqual([[4n]]);
  });
});
