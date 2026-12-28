import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { FileChoices } from "@novi/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type FileTable, previewFile, uploadedFiles } from "../src/index.ts";
import { LOAD_VERSION } from "../src/synced/delimited.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { closeNetwork } from "./support/no-network.ts";

// Its many copies are written and read within this process (`support/hosts-within.ts`).
vi.mock("node:child_process", async (original) =>
  (await import("./support/hosts-within.ts")).withHostsWithin(await original()),
);

afterAll(closeNetwork());
const folder = await mkdtemp(join(tmpdir(), "novi-kept-"));
afterAll(() => rm(folder, { recursive: true, force: true }));

type Input = FileTable["inputs"][number];
const paths: Record<string, string> = {};
/** A file as confirmed: kept under an id of its own, with its reading. */
async function file(id: string, text: string, choices: FileChoices = { header: true }) {
  const path = join(folder, id);
  await writeFile(path, text);
  paths[id] = path;
  const { reading } = await previewFile(
    { file: path, choices, maxBytes: 1024 * 1024, maxColumns: 2000, maxRows: 10 },
    new AbortController().signal,
    600_000,
  );
  return { id, reading };
}
const harness = async () =>
  new CopyHarness({
    folder: await mkdtemp(join(folder, "copy-")),
    kind: uploadedFiles(),
    config: {},
    service: { fetch: () => Promise.reject(new Error("No network")), files: [] },
  });
const table = (name: string, inputs: Input[], columnOrder?: string[]): FileTable => ({
  name,
  inputs,
  ...(columnOrder ? { columnOrder } : {}),
});
const only = (ids: readonly string[]) =>
  Object.fromEntries(ids.map((id) => [id, paths[id] as string]));

/** Every table of a copy: its columns with their types, and its rows in the order they are kept. */
async function contents(copy: CopyHarness) {
  const out: Record<string, unknown> = {};
  for (const { name } of copy.published?.declaration.tables ?? [])
    out[name] = {
      columns: await copy.query(
        `SELECT column_name, data_type FROM duckdb_columns() WHERE table_name = '${name}' ORDER BY column_index`,
      ),
      rows: await copy.query(`SELECT * FROM "${name}"`),
    };
  return out;
}

/** Syncs `files`, refusing to open any but `reads`; the copy is then the one made of them from nothing. */
async function sync(copy: CopyHarness, files: FileTable[], reads: readonly string[]) {
  copy.service.files = files;
  copy.files = only(reads);
  expect(await copy.pass()).toMatchObject({
    finished: true,
    rows: files.flatMap(({ inputs }) => inputs).reduce((sum, each) => sum + each.reading.rows, 0),
  });
  const fresh = await harness();
  fresh.service.files = files;
  fresh.files = paths;
  await fresh.pass();
  expect(await contents(copy)).toEqual(await contents(fresh));
}

const a1 = await file("a1", "city,qty\nBath,1\nBath,1\nOslo,");
const a2 = await file("a2", "qty,city\n2,Rome");
const a3 = await file("a3", "qty,city\n3,Lima");
const b1 = await file("b1", "note\nunforgettable-marker\nplain");
const c1 = await file("c1", "x\n1\n2");

describe("a table made of files", () => {
  it("has only the files read that were added, and is made again when any other changed", async () => {
    const copy = await harness();
    await sync(copy, [table("A", [a1]), table("B", [b1])], ["a1", "b1"]);
    await sync(copy, [table("A", [a1]), table("B", [b1])], []);
    await sync(copy, [table("A", [a1, a2]), table("B", [b1])], ["a2"]);
    await sync(copy, [table("A", [a1, a2]), table("B", [b1]), table("C", [c1])], ["c1"]);
    // Replaced: by a file whose columns are of other types, then by one read otherwise.
    const text = await file("a4", "city,qty\nBath,few\nOslo,7");
    const blanks = { ...text, reading: { ...text.reading } };
    await sync(copy, [table("A", [text]), table("B", [b1]), table("C", [c1])], ["a4"]);
    blanks.reading.columns = text.reading.columns.map((column) =>
      column.name === "qty" ? { ...column, type: "integer", emptyInvalid: true } : column,
    );
    await sync(copy, [table("A", [blanks]), table("B", [b1]), table("C", [c1])], ["a4"]);
    await sync(copy, [table("A", [blanks], ["qty", "city"]), table("C", [c1])], ["a4"]);
    // Neither fewer files nor the same ones in another order go on from the rows of before.
    await sync(copy, [table("A", [a1, a2, a3]), table("C", [c1])], ["a1", "a2", "a3"]);
    await sync(copy, [table("A", [a1, a3, a2]), table("C", [c1])], ["a1", "a2", "a3"]);
    await sync(copy, [table("A", [a1, a3]), table("C", [c1])], ["a1", "a3"]);
  });

  it("leaves nothing of a removed table in the next copy's file", async () => {
    const copy = await harness();
    const holds = async () =>
      (await readFile(copy.published?.file ?? "")).includes("unforgettable-marker");
    await sync(copy, [table("A", [a1]), table("B", [b1])], ["a1", "b1"]);
    expect(await holds()).toBe(true);
    await sync(copy, [table("A", [a1])], []);
    expect(await holds()).toBe(false);
  });

  it("keeps no removed row, even when the copy's record of its tables has lost what says so", async () => {
    // Enough of them that their blocks are not used again by what is written next.
    const rows = Array.from({ length: 12_000 }, (_, i) => `unforgettable-marker-${i}`);
    const many = await file("many", `note\n${rows.join("\n")}`);
    const copy = await harness();
    await sync(copy, [table("A", [a1]), table("B", [many])], ["a1", "many"]);
    const held = copy.published?.declaration.tables.find((each) => each.name === "B");
    delete held?.allRows;
    await sync(copy, [table("A", [a1])], []);
    const kept = await readFile(copy.published?.file ?? "");
    expect(kept.includes("unforgettable-marker")).toBe(false);
  });

  it("stays small through many small additions, each reading its own file alone", async () => {
    const copy = await harness();
    const rows = Array.from({ length: 4096 }, (_, i) => `${i},${i % 7}`).join("\n");
    const part = await file("part", `id,n\n${rows}`);
    const inputs: Input[] = [];
    let largest = 0;
    for (let i = 0; i < 60; i++) {
      const id = `part${i}`;
      paths[id] = paths.part as string;
      inputs.push({ ...part, id });
      copy.service.files = [table("A", inputs)];
      copy.files = only([id]);
      expect(await copy.pass()).toMatchObject({ finished: true, rows: 4096 * (i + 1) });
      largest = Math.max(largest, (await stat(copy.published?.file ?? "")).size);
    }
    // Without being written whole now and then it comes to 8 MB.
    expect(largest).toBeLessThan(5 * 1024 ** 2);
    await sync(copy, [table("A", inputs)], []);
  });

  it("goes on with an addition that stopped between two files", async () => {
    const copy = await harness();
    await sync(copy, [table("A", [a1])], ["a1"]);
    const stop = new AbortController();
    copy.service.files = [table("A", [a1, a2, a3])];
    copy.files = only(["a2"]);
    const progress = ({ rows }: { rows: number }) => {
      if (rows === 4) stop.abort();
    };
    expect(await copy.pass({ signal: stop.signal, progress })).toMatchObject({
      finished: false,
      stoppedBy: "stopped",
    });
    await sync(copy, [table("A", [a1, a2, a3])], ["a3"]);
  });

  it.each([
    ["was made before its files were kept with it", async () => null],
    [
      "holds other rows than its files gave",
      async (path: string, marks: Record<string, unknown>) => {
        const db = await DuckDBInstance.create(path);
        const connection = await db.connect();
        await connection.run(`DELETE FROM "A" WHERE city = 'Oslo'`);
        connection.closeSync();
        db.closeSync();
        return marks.A;
      },
    ],
  ])("is made again from all its files when its copy %s", async (_, change) => {
    const copy = await harness();
    await sync(copy, [table("A", [a1]), table("C", [c1])], ["a1", "c1"]);
    const { published } = copy;
    if (!published) throw Error("Nothing was published");
    published.marks = {
      ...published.marks,
      A: (await change(published.file, published.marks)) as null,
    };
    await sync(copy, [table("A", [a1, a2]), table("C", [c1])], ["a1", "a2"]);
  });

  /** Changes a published copy's file with statements of the test's own. */
  const altered = (sql: string) => async (now: string) => {
    const db = await DuckDBInstance.create(now);
    const connection = await db.connect();
    await connection.run(sql);
    connection.closeSync();
    db.closeSync();
  };
  it("takes over nothing a copy's file holds beside its tables", async () => {
    const copy = await harness();
    await sync(copy, [table("A", [a1])], ["a1"]);
    await altered(`CREATE VIEW main.more AS FROM main."A"`)(copy.published?.file ?? "");
    await sync(copy, [table("A", [a1])], ["a1"]);
    await altered(`CREATE INDEX more ON main."A" (qty)`)(copy.published?.file ?? "");
    await sync(copy, [table("A", [a1])], ["a1"]);
    expect(
      await copy.query(
        `SELECT view_name FROM duckdb_views() WHERE NOT internal UNION ALL SELECT index_name FROM duckdb_indexes()`,
      ),
    ).toEqual([]);
  });

  it.each([
    ["cannot be read", (now: string) => writeFile(now, "not a database")],
    ["is an older one put in its place", (now: string, before: string) => copyFile(before, now)],
    [
      "has a view where the table was",
      altered(
        `CREATE SCHEMA other; CREATE TABLE other."A" AS FROM main."A"; DROP TABLE main."A";
         CREATE VIEW main."A" AS SELECT 4 AS qty, 'Pisa' AS city`,
      ),
    ],
  ])("is made again from its files when the copy to take it from %s", async (_, change) => {
    const copy = await harness();
    // Two copies of as many rows: a count alone does not tell them apart.
    await sync(copy, [table("A", [a2]), table("B", [b1])], ["a2", "b1"]);
    const before = join(folder, "before");
    await copyFile(copy.published?.file ?? "", before);
    await sync(copy, [table("A", [a3]), table("B", [b1])], ["a3"]);
    await change(copy.published?.file ?? "", before);
    await sync(copy, [table("A", [a3])], ["a3"]);
  });
});

it("loads each kind of value as this LOAD_VERSION says: raise it when a value here changes", async () => {
  const values = {
    text: [" 007 ", " 007 "],
    integer: ["+0042", "42"],
    decimal: ["-1.50", "-1.50"],
    boolean: ["Yes", "true"],
    date: ["2024-02-29", "2024-02-29"],
    "day-first": ["1/2/2026", "2026-02-01"],
    "month-first": ["1/2/2026", "2026-01-02"],
    local: ["2026-01-02T03:04:05.678912", "2026-01-02 03:04:05.678"],
    instant: ["2026-01-02 03:04:05.678912+0530", "2026-01-01 21:34:05.678+00"],
  } as const;
  const types = Object.keys(values) as (keyof typeof values)[];
  const lines = [
    types,
    types.map((type) => values[type][0]),
    types.map(() => ""),
    types.map((type) => (type === "text" ? '""' : "?")),
  ];
  const each = await file("each", lines.map((line) => line.join(",")).join("\n"), {
    header: true,
    columns: types.map((type) => ({ type, emptyInvalid: true })),
  });
  const copy = await harness();
  await sync(copy, [table("A", [each])], ["each"]);
  const loaded = await copy.query(
    `SELECT ${types.map((type) => `CAST("${type}" AS VARCHAR)`).join(", ")} FROM "A"`,
  );
  const missing = types.map(() => null);
  expect({ LOAD_VERSION, loaded }).toEqual({
    LOAD_VERSION: 1,
    loaded: [types.map((type) => values[type][1]), missing, ["", ...missing.slice(1)]],
  });
});
