import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DuckDBInstance } from "@duckdb/node-api";
import { type FormValue, type Json, nameCharacterProblem } from "@novi/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  allowedName,
  azureDevOpsBoards,
  copyNames,
  MAX_BATCH_BYTES,
  MAX_BATCH_CELLS,
  MAX_BATCH_VALUES,
  MAX_COLUMNS,
  MAX_PLACE_BYTES,
  MAX_PLACE_DEPTH,
  type PullBatch,
  type Replaces,
  type ServiceRequest,
  type SyncedContext,
  type SyncedTable,
  WorkingCopy,
} from "../src/index.ts";
import { PAGE_BYTES, PAGE_ROWS } from "../src/synced/kinds/azure-devops/odata.ts";
import { scanXml } from "../src/synced/xml.ts";
import { AnalyticsStandIn, Organization } from "./support/analytics-standin.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { closeNetwork } from "./support/no-network.ts";

// Its many copies are written and read within this process (`support/hosts-within.ts`).
vi.mock("node:child_process", async (original) =>
  (await import("./support/hosts-within.ts")).withHostsWithin(await original()),
);

/**
 * The bounds the store and the sync hold every kind to, and the Azure DevOps
 * kind's own against a service that sends more than it was asked for. Each
 * case is what a hostile service (or an address an administrator typed)
 * could send; nothing here reaches the network.
 */

afterAll(closeNetwork());

const root = mkdtempSync(join(tmpdir(), "novi-bounds-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const neverAsked = () => new AbortController().signal;

/** A working copy of its own, started with `tables`, given to `work`, then closed. */
async function withCopy<T>(
  tables: SyncedTable[],
  work: (copy: WorkingCopy, folder: string) => Promise<T>,
): Promise<T> {
  const folder = mkdtempSync(join(root, "copy-"));
  const copy = await WorkingCopy.open({
    file: join(folder, "work-1.duckdb"),
    base: null,
    tempDirectory: folder,
  });
  try {
    await copy.declare(tables);
    for (const table of tables) await copy.start(table);
    return await work(copy, folder);
  } finally {
    await copy.close();
  }
}

/** One table's rows, by the copy's names, from a finished copy file. */
async function readBack(file: string, sql: string): Promise<Record<string, Json>[]> {
  const instance = await DuckDBInstance.create(file, { access_mode: "READ_ONLY" });
  const connection = await instance.connect();
  try {
    return (await connection.runAndReadAll(sql)).getRowObjectsJson() as Record<string, Json>[];
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

const table = (name: string, columns: string[], key = [columns[0] ?? "id"]): SyncedTable => ({
  name,
  key,
  columns: columns.map((column, index) => ({
    name: column,
    type: index === 0 ? "integer" : "text",
  })),
});

const wholeTable: Replaces = { kind: "table" };

/** What `support/wide-batch.ts` prints: how a read of many new columns ended, and what it cost. */
interface WideOutcome {
  finished: boolean;
  message?: string;
  columnsHeld: number;
  ms: number;
  maxRssMb: number;
}

/**
 * Writes an open table whose rows bring `columns` new columns, `perBatch` a
 * batch, in a process of its own, so its memory is the store's alone.
 */
async function wideBatch(columns: number, perBatch: number, rowsFirst = 0): Promise<WideOutcome> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      join(import.meta.dirname, "support", "wide-batch.ts"),
      String(columns),
      String(perBatch),
      "1",
      String(rowsFirst),
    ],
    { cwd: join(import.meta.dirname, "..") },
  );
  return JSON.parse(stdout) as WideOutcome;
}

describe("the store's bounds", () => {
  it("refuses a batch of more values than it writes at once, naming the table", async () => {
    const columns = ["id", ...Array.from({ length: 999 }, (_, index) => `c${index}`)];
    const rows = Math.floor(MAX_BATCH_VALUES / columns.length) + 1;
    await withCopy([table("wide_rows", columns)], async (copy) => {
      await copy.begin("wide_rows", wholeTable);
      const row = Object.fromEntries(
        columns.map((column, index) => [column, index === 0 ? 1 : "x"]),
      );
      const batch: PullBatch = { rows: Array.from({ length: rows }, () => row), resume: 1 };
      await expect(copy.write("wide_rows", batch)).rejects.toThrow(
        /A batch of wide_rows held 1,001 rows, more than 1,000,000 values in all, which is as many as Novi writes at once/,
      );
    });
  });

  it("counts the values rows hold, not the columns they leave out, up to the places it writes", async () => {
    const columns = ["id", ...Array.from({ length: 999 }, (_, index) => `c${index}`)];
    await withCopy([table("sparse_rows", columns)], async (copy) => {
      await copy.begin("sparse_rows", wholeTable);
      // Items of several shapes: each row fills two of a thousand columns.
      const sparse = Array.from({ length: 5_000 }, (_, index) => ({
        id: index,
        [`c${index % 999}`]: "x",
      }));
      expect(await copy.write("sparse_rows", { rows: sparse, resume: 1 })).toBe(5_000);
      const many = Math.floor(MAX_BATCH_CELLS / columns.length) + 1;
      const rows = Array.from({ length: many }, (_, index) => ({ id: index }));
      await expect(copy.write("sparse_rows", { rows, resume: 2 })).rejects.toThrow(
        /A batch of sparse_rows held 16,001 rows, 16,001,000 places in all for 1,000 columns, more than Novi writes at once \(16,000,000\)/,
      );
    });
  });

  it("refuses a batch of more text than it writes at once, naming the table", async () => {
    await withCopy([table("long_text", ["id", "body"])], async (copy) => {
      await copy.begin("long_text", wholeTable);
      const body = "x".repeat(MAX_BATCH_BYTES / 4);
      const rows = Array.from({ length: 5 }, (_, index) => ({ id: index, body }));
      await expect(copy.write("long_text", { rows, resume: 1 })).rejects.toThrow(
        /A batch of long_text came to more than Novi writes at once \(32 MB of values\)/,
      );
    });
  });

  it("keeps a table of as many columns as it allows, and refuses one more in words", async () => {
    const most = ["id", ...Array.from({ length: MAX_COLUMNS - 1 }, (_, index) => `field_${index}`)];
    const file = await withCopy([table("widest", most)], async (copy, folder) => {
      await copy.begin("widest", wholeTable);
      const row = Object.fromEntries(most.map((column, index) => [column, index === 0 ? 1 : "v"]));
      await copy.write("widest", { rows: [row, { ...row, id: 2 }], resume: 1 });
      await copy.end("widest", { mark: null });
      await copy.finish();
      return join(folder, "work-1.duckdb");
    });
    const [counted] = await readBack(
      file,
      `SELECT count(*)::INTEGER AS n, max("field_1998") AS v FROM widest`,
    );
    expect(counted).toEqual({ n: 2, v: "v" });

    await expect(
      withCopy([table("too_wide", [...most, "one_more"])], async () => undefined),
    ).rejects.toThrow(
      /The table too_wide has 2,001 columns, more than Novi keeps in one table of a copy \(2,000\), so the sync stopped/,
    );
  });

  // A process of Node and DuckDB alone holds about 170 MB. Adding columns one transaction at a
  // time for all of them held 1.35 GB for 1,998 and ran out of memory for more.
  it("adds the most columns a table may have in a few hundred megabytes, at once, a hundred a batch, or onto rows", async () => {
    const [atOnce, inBatches, ontoRows] = await Promise.all([
      wideBatch(MAX_COLUMNS - 1, MAX_COLUMNS - 1),
      wideBatch(MAX_COLUMNS - 1, 100),
      // Onto 50,000 rows read before them, whose empty values each column added holds.
      wideBatch(MAX_COLUMNS - 1, MAX_COLUMNS - 1, 50_000),
    ]);
    expect(atOnce).toMatchObject({ finished: true, columnsHeld: MAX_COLUMNS });
    expect(atOnce.maxRssMb).toBeLessThan(640);

    expect(inBatches).toMatchObject({ finished: true, columnsHeld: MAX_COLUMNS });
    expect(inBatches.maxRssMb).toBeLessThan(800);

    expect(ontoRows).toMatchObject({ finished: true, columnsHeld: MAX_COLUMNS });
    expect(ontoRows.maxRssMb).toBeLessThan(800);
  });

  it("refuses a batch that would take a table past its columns before adding any of them", async () => {
    const tooMany = {
      finished: false,
      message:
        "The table items has 5,001 columns, more than Novi keeps in one table of a copy (2,000), so the sync stopped. The copy before is kept.",
    };
    const [atOnce, past] = await Promise.all([
      wideBatch(5_000, 5_000),
      wideBatch(MAX_COLUMNS + 100, 100),
    ]);
    // The key, and the stage's own order: nothing of the batch was added.
    expect(atOnce).toMatchObject({ ...tooMany, columnsHeld: 2 });
    expect(atOnce.maxRssMb).toBeLessThan(400);

    expect(past).toMatchObject({
      ...tooMany,
      message: tooMany.message.replace("5,001", "2,001"),
      // The key, the stage's order, and nineteen batches of a hundred: not the twentieth.
      columnsHeld: 1_902,
    });
  });

  it("writes a full read of many rows of a wide table in the memory it gives the writer", async () => {
    // Items of several shapes make a table of hundreds of columns, each row filling a third.
    const columns = ["id", ...Array.from({ length: 299 }, (_, index) => `c${index}`)];
    const total = 30_000;
    const batchRows = 3_000;
    const file = await withCopy(
      [{ ...table("many_shapes", columns), openColumns: true }],
      async (copy, folder) => {
        await copy.begin("many_shapes", wholeTable);
        for (let at = 0; at < total; at += batchRows) {
          const rows = Array.from({ length: Math.min(batchRows, total - at) }, (_, offset) => {
            const id = at + offset;
            const row: Record<string, Json> = { id };
            for (let column = id % 3; column < 299; column += 3) {
              row[`c${column}`] = `value ${id} of column ${column}`;
            }
            return row;
          });
          await copy.write("many_shapes", { rows, resume: at });
        }
        await copy.end("many_shapes", { mark: null });
        await copy.finish();
        return join(folder, "work-1.duckdb");
      },
    );
    const [counted] = await readBack(
      file,
      `SELECT count(*)::INTEGER AS n, count("c298")::INTEGER AS held, max("c2") AS v FROM many_shapes`,
    );
    expect(counted).toEqual({ n: total, held: 10_000, v: "value 9998 of column 2" });
  });

  it("refuses a pull that leads back to a place it read, so a service cannot keep it going round", async () => {
    await withCopy([table("circle", ["id", "v"])], async (copy) => {
      await copy.begin("circle", { kind: "rows" });
      await copy.write("circle", { rows: [{ id: 1, v: "a" }], resume: { link: "page-2" } });
      await copy.write("circle", { rows: [{ id: 2, v: "b" }], resume: { link: "page-3" } });
      await expect(
        copy.write("circle", { rows: [{ id: 1, v: "a" }], resume: { link: "page-2" } }),
      ).rejects.toThrow(/The service led the sync of circle back to a place it had already read/);
    });
  });

  it("refuses a place to go on from, or a mark, it cannot keep", async () => {
    let deep: Json = "bottom";
    for (let level = 0; level <= MAX_PLACE_DEPTH; level++) deep = [deep];
    const cases: [Json, RegExp][] = [
      [{ link: "a\u0000b" }, /a character that cannot be stored/],
      [{ link: "\ud800" }, /a character that cannot be stored/],
      [deep, /nests deeper than 32 levels/],
      [
        JSON.parse(`${"[".repeat(5000)}1${"]".repeat(5000)}`) as Json,
        /nests deeper than 32 levels/,
      ],
      [{ link: "x".repeat(MAX_PLACE_BYTES + 1) }, /too large|larger than 64 KB/],
      [{ at: Number.NaN } as unknown as Json, /not finite/],
    ];
    await withCopy([table("places", ["id"])], async (copy) => {
      await copy.begin("places", wholeTable);
      for (const [resume, why] of cases) {
        const refused = copy.write("places", { rows: [], resume });
        await expect(refused).rejects.toThrow(/where its pull of places goes on from/);
        await expect(refused).rejects.toThrow(why);
      }
      for (const [mark, why] of cases) {
        const refused = copy.end("places", { mark });
        await expect(refused).rejects.toThrow(/where its next pull of places starts/);
        await expect(refused).rejects.toThrow(why);
      }
    });
  });

  it("gives a service's names the rule names people type keep, one place for both", () => {
    // Characters that reorder text or are not shown: each one `_`, as core's rule finds them.
    expect(allowedName("\u202Etxt.exe")).toBe("_txt.exe");
    expect(allowedName("total\u200Bdue")).toBe("total_due");
    expect(allowedName("soft\u00ADhyphen")).toBe("soft_hyphen");
    expect(allowedName("a\u2028b")).toBe("a_b");
    expect(allowedName("c\uD800d")).toBe("c_d");
    // The joiners scripts and emoji need stay, as in a name people type.
    expect(allowedName("👩\u200D💻 hours")).toBe("👩\u200D💻 hours");
    for (const name of ["\u202Etxt.exe", "total\u200Bdue", "c\uD800d"]) {
      expect(nameCharacterProblem(allowedName(name))).toBeNull();
    }
    // Two names apart only by a hidden character stay apart.
    const named = copyNames(["id", "i\u200Bd"]);
    expect(new Set(named.values()).size).toBe(2);
  });

  it("gives every name the service uses a name SQL can use, keeping the service's as its label", async () => {
    const odd = `a"b'); DROP TABLE t; --`;
    const long = "x".repeat(64);
    const columns = ["id", odd, "Name", "name", "a\u0007b", long, "__novi_seq", "rowid", ""];
    const tables = [
      table("t", columns),
      table("novi_batch", ["id", "v"]),
      table("novi_gone", ["id", "v"]),
      table("__novi_sync", ["id", "v"]),
      table("duckdb_tables", ["id"]),
    ];
    const { declaration, file } = await withCopy(tables, async (copy, folder) => {
      await copy.begin("t", wholeTable);
      await copy.write("t", {
        rows: [
          {
            id: 1,
            [odd]: "o",
            Name: "upper",
            name: "lower",
            "a\u0007b": "c",
            [long]: "l",
            __novi_seq: "s",
            rowid: "mine",
            "": "e",
          },
        ],
        resume: 1,
      });
      await copy.end("t", { mark: null });
      // Changes with deletes, in tables named like the store's own.
      for (const name of ["novi_batch", "novi_gone", "__novi_sync"]) {
        await copy.begin(name, { kind: "rows" });
        await copy.write(name, {
          rows: [
            { id: 1, v: "a" },
            { id: 2, v: "b" },
            { id: 3, v: "c" },
          ],
          resume: 1,
        });
        await copy.write(name, { rows: [], deletes: [{ id: 2 }], resume: 2 });
        await copy.end(name, { mark: null });
      }
      await copy.begin("duckdb_tables", wholeTable);
      await copy.write("duckdb_tables", { rows: [{ id: 7 }], resume: 1 });
      await copy.end("duckdb_tables", { mark: null });
      return { declaration: await copy.finish(), file: join(folder, "work-1.duckdb") };
    });

    const t = declaration.tables.find((each) => each.name === "t");
    const named = Object.fromEntries(
      (t?.columns ?? []).map((column) => [column.label ?? column.name, column.name]),
    );
    expect(named[odd]).toBe(odd);
    expect(named.Name).toBe("Name");
    expect(named.name).toMatch(/^name_[0-9a-f]{6}$/);
    expect(named["a\u0007b"]).toBe("a_b");
    expect(named[long]).toMatch(/^x{54}_[0-9a-f]{8}$/);
    expect(named.__novi_seq).toBe("x__novi_seq");
    expect(named[""]).toBe("column");
    expect(t?.columns.find((column) => column.name === "Name")?.label).toBeUndefined();
    expect(t?.columns.find((column) => column.name === named.name)?.label).toBe("name");

    const quoted = (name: string | undefined) => `"${String(name).replaceAll('"', '""')}"`;
    const [row] = await readBack(
      file,
      `SELECT ${[odd, "Name", "name", "a\u0007b", long, "__novi_seq", "rowid", ""].map((name) => quoted(named[name])).join(", ")} FROM t`,
    );
    expect(Object.values(row ?? {})).toEqual(["o", "upper", "lower", "c", "l", "s", "mine", "e"]);

    for (const name of ["novi_batch", "novi_gone"]) {
      expect(await readBack(file, `SELECT id::INTEGER AS id, v FROM ${name} ORDER BY id`)).toEqual([
        { id: 1, v: "a" },
        { id: 3, v: "c" },
      ]);
    }
    const reserved = declaration.tables.find((each) => each.label === "__novi_sync");
    expect(reserved?.name).toBe("x__novi_sync");
    expect(await readBack(file, `SELECT count(*)::INTEGER AS n FROM x__novi_sync`)).toEqual([
      { n: 2 },
    ]);
    expect(await readBack(file, `SELECT id::INTEGER AS id FROM main.duckdb_tables`)).toEqual([
      { id: 7 },
    ]);
  });
});

describe("Azure DevOps against a service that sends too much", () => {
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 11, 10, 15, 30);
  const PAT: FormValue = {
    organization: "fabrikam",
    signIn: "pat",
    token: "pat-right",
    boardDays: 5,
  };

  async function standInWith(options: {
    items: number;
    pageSize?: number;
    honorPreference?: boolean;
  }) {
    const org = new Organization({
      projects: 1,
      itemsPerProject: options.items,
      revisionsPerItem: 1,
      users: 2,
      start: NOW - 30 * DAY,
      now: NOW,
      boardDays: 5,
    });
    const standIn = new AnalyticsStandIn(org, {
      ...(options.pageSize ? { pageSize: options.pageSize } : {}),
      ...(options.honorPreference === undefined
        ? {}
        : { honorPreference: options.honorPreference }),
    });
    const kind = azureDevOpsBoards({
      analyticsOrigin: "https://analytics.dev.azure.com",
      loginOrigin: "https://login.example.com",
      now: () => org.now,
    });
    return { org, standIn, kind };
  }

  /** The kind's connection on `service`, and its work items table. */
  async function workItems(kind: ReturnType<typeof azureDevOpsBoards>, service: SyncedContext) {
    const connection = await kind.connect(PAT, service);
    const tables = await connection.tables(neverAsked());
    const items = tables.find((each) => each.name === "work_items");
    if (!items) throw new Error("no work_items");
    return { connection, items };
  }

  it("refuses a page of more items than it asked for, counting them before reading the page", async () => {
    const { standIn, kind } = await standInWith({ items: 5 });
    // The smallest entities a page can hold: 10 million of them in 30 MB.
    const flood = `{"value":[${"{},".repeat(10_000_000)}{}]}`;
    expect(flood.length).toBeLessThan(PAGE_BYTES);
    standIn.pageText = (set) => (set === "WorkItems" ? flood : null);
    // What the reader took in of the service: pages, the largest, and the most it asked for.
    const inner = standIn.service();
    const taken = { pages: 0, largest: 0, asked: 0 };
    const counting: SyncedContext = {
      fetch: async (url, request) => {
        const answer = await inner.fetch(url, request);
        if (new URL(url).pathname.endsWith("/WorkItems")) {
          taken.pages++;
          taken.largest = Math.max(taken.largest, answer.text.length);
          taken.asked = Math.max(taken.asked, request.maxBytes ?? 0);
        }
        return answer;
      },
    };
    const { connection, items } = await workItems(kind, counting);
    const parse = vi.spyOn(JSON, "parse");
    try {
      const pull = await connection.pull(items, {
        mark: null,
        resume: null,
        resumes: null,
        signal: neverAsked(),
      });
      await expect(pull.batches.next()).rejects.toThrow(
        /Azure DevOps sent a page of more items than Novi asked for \(at most 1,000\)/,
      );
      // Parsing 10 million entities would cost gigabytes; counting them costs nothing.
      const parsedTheFlood = parse.mock.calls.some(
        ([text]) => typeof text === "string" && text.length > 1_000_000,
      );
      expect(parsedTheFlood).toBe(false);
      // It held one page's text, within what it asked the service for, and built nothing of it.
      expect({
        pages: taken.pages,
        asked: taken.asked,
        within: taken.largest <= taken.asked,
      }).toEqual({ pages: 1, asked: PAGE_BYTES, within: true });
    } finally {
      parse.mockRestore();
      await connection.close();
    }
  });

  it("reads a property's Name, not a prefixed attribute of the same local name", async () => {
    const { org, standIn, kind } = await standInWith({ items: 3 });
    const metadata = org.metadata();
    const title = '<Property Name="Title" Type="Edm.String">';
    expect(metadata).toContain(title);
    standIn.metadataText = metadata.replaceAll(
      title,
      '<Property Name="Title" x:Name="AreaPath" Type="Edm.String">',
    );
    const harness = new CopyHarness({
      folder: mkdtempSync(join(root, "prefixed-")),
      kind,
      config: PAT,
      service: standIn.service(),
    });
    expect(await harness.pass()).toMatchObject({ finished: true });
    const titles = await harness.query("select title from work_items order by id");
    expect(titles.map(([value]) => value)).toEqual([
      expect.stringMatching(/ 1$/),
      expect.stringMatching(/ 2$/),
      expect.stringMatching(/ 3$/),
    ]);
  });

  it("asks for pages no larger than it reads, and bounds what each answer may be", async () => {
    const { standIn, kind } = await standInWith({ items: 5 });
    const asked: { url: string; maxBytes: number | undefined; prefer: string | undefined }[] = [];
    const inner = standIn.service();
    const watched: SyncedContext = {
      fetch: (url, request: ServiceRequest) => {
        asked.push({ url, maxBytes: request.maxBytes, prefer: request.headers?.prefer });
        return inner.fetch(url, request);
      },
    };
    const harness = new CopyHarness({
      folder: mkdtempSync(join(root, "asked-")),
      kind,
      config: PAT,
      service: watched,
    });
    expect(await harness.pass()).toMatchObject({ finished: true });
    expect(asked.length).toBeGreaterThan(5);
    for (const request of asked) {
      expect(request.maxBytes ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(PAGE_BYTES);
    }
    const pages = asked.filter((request) => request.prefer !== undefined);
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      const rows = Number(/odata\.maxpagesize=(\d+)/.exec(page.prefer ?? "")?.[1]);
      expect(rows).toBeGreaterThanOrEqual(50);
      expect(rows).toBeLessThanOrEqual(PAGE_ROWS);
    }
  });

  it("writes a large page in batches of at most a thousand, and goes on from the middle of one", async () => {
    // A service that pays no heed to the size asked for: pages of 2,600 items.
    const { org, standIn, kind } = await standInWith({
      items: 2_600,
      pageSize: 2_600,
      honorPreference: false,
    });
    const { connection, items } = await workItems(kind, standIn.service());
    try {
      const pull = await connection.pull(items, {
        mark: null,
        resume: null,
        resumes: null,
        signal: neverAsked(),
      });
      const sizes: number[] = [];
      const ids: number[] = [];
      let middle: Json | null = null;
      for (let next = await pull.batches.next(); !next.done; next = await pull.batches.next()) {
        sizes.push(next.value.rows.length);
        ids.push(...next.value.rows.map((row) => Number(row.id)));
        if (sizes.length === 1) middle = next.value.resume;
      }
      expect(sizes).toEqual([1000, 1000, 600]);
      expect(new Set(ids).size).toBe(org.items.size);
      expect(middle).toMatchObject({ skip: 1000 });

      // Stopped after the first batch: the pull goes on with the 1,001st item of the same page.
      const again = await connection.pull(items, {
        mark: null,
        resume: middle,
        resumes: pull.replaces,
        signal: neverAsked(),
      });
      const rest: number[] = [];
      for (let next = await again.batches.next(); !next.done; next = await again.batches.next()) {
        rest.push(...next.value.rows.map((row) => Number(row.id)));
      }
      expect(rest).toEqual(ids.slice(1000));
    } finally {
      await connection.close();
    }
  });

  it("stops a sync whose next link leads back to the page it is on", async () => {
    const { standIn, kind } = await standInWith({ items: 5 });
    const inner = standIn.service();
    let pages = 0;
    const circling: SyncedContext = {
      fetch: async (url, request) => {
        const answer = await inner.fetch(url, request);
        if (!new URL(url).pathname.endsWith("/WorkItems")) return answer;
        pages++;
        const body = JSON.parse(answer.text) as Record<string, unknown>;
        return { ...answer, text: JSON.stringify({ ...body, "@odata.nextLink": url }) };
      },
    };
    const harness = new CopyHarness({
      folder: mkdtempSync(join(root, "circle-")),
      kind,
      config: PAT,
      service: circling,
    });
    await expect(harness.pass()).rejects.toThrow(
      /The service led the sync of work_items back to a place it had already read/,
    );
    expect(pages).toBe(2);
    expect(harness.published).toBeNull();
  });
});

describe("reading a service's XML", () => {
  const LIMITS = { maxLength: 64 * 1024 * 1024, maxDepth: 32 };
  /** The scanner's work on `text` (characters it looked at), and the refusal it ended with. */
  function scan(text: string): { work: number; refused: string | null } {
    const work = { characters: 0 };
    try {
      scanXml(text, "The document", { ...LIMITS, work, onStart() {}, onEnd() {} });
      return { work: work.characters, refused: null };
    } catch (error) {
      return { work: work.characters, refused: (error as Error).message };
    }
  }

  const hostile: [string, (count: number) => string, RegExp][] = [
    [
      "entity types that never close",
      (count) => `<Schema>${`<EntityType Name="WorkItem">`.repeat(count)}`,
      /too deep|not closed|never closed/,
    ],
    [
      "properties that never close",
      (count) =>
        `<Schema><EntityType Name="W">${`<Property Name="A" Type="Edm.String">`.repeat(count)}</EntityType></Schema>`,
      /too deep|does not match|not closed/,
    ],
    ["a tag that never ends", (count) => `<Schema><Property Name="${"a".repeat(count)}`, /./],
    ["a comment that never ends", (count) => `<Schema><!--${"- ".repeat(count)}`, /never closed/],
    ["a comment of dashes", (count) => `<Schema><!--${"-".repeat(count)}`, /a comment holds --/],
    [
      "entities that expand",
      (count) =>
        `<!DOCTYPE x [<!ENTITY a "${"a".repeat(count)}"><!ENTITY b "&a;&a;&a;&a;">]><Schema>&b;</Schema>`,
      /declares a document type/,
    ],
  ];

  it.each(hostile)(
    "refuses %s, in work that grows with its length and no faster",
    (_, make, why) => {
      const small = make(20_000);
      const large = make(80_000);
      const first = scan(small);
      const second = scan(large);
      expect(first.refused).toMatch(why);
      expect(second.refused).toMatch(why);
      // Each character is looked at no more than twice, so four times the text is four times the work.
      expect(first.work).toBeLessThanOrEqual(2 * small.length);
      expect(second.work).toBeLessThanOrEqual(2 * large.length);
    },
  );

  it("does work in proportion to a well-formed document's length", () => {
    const friendly = (count: number) =>
      `<Schema><EntityType Name="WorkItem">${Array.from(
        { length: count },
        (_, index) =>
          `<Property Name="Custom_F${index}" Type="Edm.String"><Annotation Term="Ref.ReferenceName" String="Custom.F${index}"/></Property>`,
      ).join("")}</EntityType></Schema>`;
    for (const count of [1_000, 8_000]) {
      const text = friendly(count);
      const { work, refused } = scan(text);
      expect(refused).toBeNull();
      expect(work).toBeGreaterThanOrEqual(text.length - 1);
      expect(work).toBeLessThanOrEqual(2 * text.length);
    }
  });

  /** Each start the scanner gives for `text`: its name and attributes. */
  function starts(text: string): [string, Record<string, string>][] {
    const seen: [string, Record<string, string>][] = [];
    scanXml(text, "The document", {
      ...LIMITS,
      onStart: (start) => seen.push([start.name, Object.fromEntries(start.attributes)]),
      onEnd() {},
    });
    return seen;
  }

  const notWellFormed: [string, string, RegExp][] = [
    [
      "an attribute given twice",
      `<Property Name="Title" Name="Secret"/>`,
      /the same attribute twice/,
    ],
    ["a < in a value", `<Property Name="a<b"/>`, /an attribute's value holds a </],
    ["a quote for a name", `<"Property" Name="x"/>`, /a character XML does not allow in names/],
    ["a quote in a name", `<Property Na"me="x"/>`, /a character XML does not allow in names/],
    ["a name that begins with a digit", `<1Property/>`, /a character XML does not allow in names/],
    ["two roots", `<a/><b/>`, /more than one root element/],
    ["text before the root", `junk<a/>`, /text outside its root element/],
    ["text after the root", `<a/>junk`, /text outside its root element/],
    ["a section outside the root", `<![CDATA[x]]><a/>`, /text outside its root element/],
    ["no root", `<?xml version="1.0"?><!-- only this -->`, /no root element/],
    ["nothing", ``, /no root element/],
    ["-- inside a comment", `<!-- a -- b --><a/>`, /a comment holds --/],
    ["a comment that ends in -", `<a><!-- a ---></a>`, /a comment holds --/],
    [
      "a reference to half a surrogate pair",
      `<a n="&#xD800;"/>`,
      /refers to a character XML does not allow/,
    ],
    [
      "a reference to a control character",
      `<a n="&#x1;"/>`,
      /refers to a character XML does not allow/,
    ],
    ["a reference to nothing", `<a n="&#0;"/>`, /refers to a character XML does not allow/],
    [
      "a reference to a non-character",
      `<a n="&#xFFFE;"/>`,
      /refers to a character XML does not allow/,
    ],
    ["a reference past Unicode", `<a n="&#x110000;"/>`, /refers to a character XML does not allow/],
    ["a reference with an upper-case X", `<a n="&#X41;"/>`, /unknown reference/],
    ["a reference with letters after its digits", `<a n="&#65abc;"/>`, /unknown reference/],
    ["a reference never ended", `<a n="&amp"/>`, /unknown reference/],
    [
      "a control character written in a value",
      `<a n="\u0001"/>`,
      /a value holds a character XML does not allow/,
    ],
    [
      "half a surrogate pair written in a value",
      `<a n="\uD800"/>`,
      /a value holds a character XML does not allow/,
    ],
    ["attributes with no space between", `<a b="1"c="2"/>`, /not followed by space/],
  ];

  it.each(notWellFormed)("refuses %s, as XML does, saying why", (_, text, why) => {
    const { refused } = scan(text);
    expect(refused).toMatch(/^The document could not be read \(/);
    expect(refused).toMatch(why);
  });

  it("gives an attribute by its name as written, so a prefixed one is not the unprefixed one", () => {
    expect(starts(`<Property Name="Title" x:Name="AreaPath" Type="Edm.String"/>`)).toEqual([
      ["Property", { Name: "Title", "x:Name": "AreaPath", Type: "Edm.String" }],
    ]);
    expect(starts(`<Property x:Name="AreaPath" Type="Edm.String"/>`)).toEqual([
      ["Property", { "x:Name": "AreaPath", Type: "Edm.String" }],
    ]);
    // An element is given by its name without its prefix.
    expect(starts(`<edm:EntityType Name="W"></edm:EntityType>`)).toEqual([
      ["EntityType", { Name: "W" }],
    ]);
  });

  it("reads a value's line ends and tabs as spaces and its references as written, as XML does", () => {
    expect(
      starts(
        `<a n="one\r\ntwo\rthree\nfour\tfive" m="x&#10;y&#9;z&#13;" k='&lt;&quot;&apos;&gt;&amp;&#x1F600;&#128512;'/>`,
      ),
    ).toEqual([["a", { n: "one two three four five", m: "x\ny\tz\r", k: `<"'>&😀😀` }]]);
  });

  it("reads what XML allows around the root: a byte-order mark, a declaration, comments, instructions, and space", () => {
    const text = `\uFEFF<?xml version="1.0"?>\n<!-- before -->\n<𝔼𝕟𝕥𝕚𝕥𝕪 𝒩="😀"><!-- - inside - --><![CDATA[<x>]]></𝔼𝕟𝕥𝕚𝕥𝕪>\n<?after?>\n`;
    expect(starts(text)).toEqual([["𝔼𝕟𝕥𝕚𝕥𝕪", { 𝒩: "😀" }]]);
  });

  it("refuses a document past its length before reading it", () => {
    expect(() =>
      scanXml("<a/>".repeat(10), "The document", {
        maxLength: 39,
        maxDepth: 4,
        onStart() {},
        onEnd() {},
      }),
    ).toThrow(/The document could not be read \(it is too large\)/);
  });
});

describe("an input the server alone may name", () => {
  const records = { ...table("records", ["number"], []), allRows: true };
  it("refuses a path offered as a file id and discards the working copy", async () => {
    await withCopy([records], async (copy) => {
      await copy.begin("records", wholeTable);
      await expect(
        copy.write("records", {
          resume: 1,
          rows: [],
          file: {
            id: "../../other.csv",
            reading: {
              version: 1,
              rows: 1,
              delimiter: ",",
              header: true,
              columns: [
                { name: "number", type: "integer", scale: 0, omit: false, emptyInvalid: false },
              ],
            },
          },
        }),
      ).rejects.toMatchObject({ details: { discardWorking: true } });
    });
  });
  it("a pull without a key must replace the entire table", async () => {
    await withCopy([records], async (copy) => {
      await expect(copy.begin("records", { kind: "rows" })).rejects.toThrow();
    });
  });
});
