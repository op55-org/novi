import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { READ_SLACK } from "../src/batch-bytes.ts";
import { JsonRows } from "../src/json-rows.ts";
import { NO_ROOM, TOO_LONG } from "../src/row-pieces.ts";
import { RecordingRoom } from "./support/room.ts";

/** A stream of `text`, handed over in pieces of `size` bytes. */
function pieces(text: string, size: number): Readable {
  const bytes = Buffer.from(text, "utf8");
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += size) parts.push(bytes.subarray(at, at + size));
  return Readable.from(parts);
}

const SIZES = [1, 2, 3, 7, 64, 4096];

/** Every row of `rows`, parsed. */
async function read(rows: JsonRows): Promise<unknown[]> {
  const found: unknown[] = [];
  for (;;) {
    const row = await rows.row(1000);
    if (row === null) return found;
    if (typeof row !== "string") throw new Error("A row was not read.");
    found.push(JSON.parse(row));
  }
}

it("reads a key's rows as they arrive, and what the document says around them", async () => {
  const cells = [["1", null, 'a]"[,\\'], ["é", "{", "\n"], [], ['["rows":[', "}", ""]];
  const document = {
    // The key as a value, and within another string, is no key.
    columns: [{ name: "rows" }, { name: 'x"rows":[' }],
    status: { state: "done", rowsRead: [1] },
    result: { rows: cells, next: { index: 1 } },
    more: false,
  };
  for (const text of [JSON.stringify(document), JSON.stringify(document, null, 2)]) {
    for (const size of SIZES) {
      const rows = new JsonRows(pieces(text, size), "rows");
      expect(await rows.before()).toEqual({
        columns: document.columns,
        status: document.status,
        result: { rows: [] },
      });
      expect(rows.found).toBe(true);
      expect(await read(rows)).toEqual(cells);
      expect(await rows.after()).toEqual({
        ...document,
        result: { ...document.result, rows: [] },
      });
    }
  }
});

it("reads a document that is its rows, and one that has none", async () => {
  for (const size of SIZES) {
    const whole = new JsonRows(pieces(' [["1"],\n["2"]]\n', size), "rows");
    expect(await whole.before()).toEqual([]);
    expect(await read(whole)).toEqual([["1"], ["2"]]);
    expect(await whole.after()).toEqual([]);

    const empty = new JsonRows(pieces("[]", size), "rows");
    await empty.before();
    expect(empty.found).toBe(true);
    expect(await read(empty)).toEqual([]);

    const none = new JsonRows(pieces('{"state":"RUNNING","tags":["rows"]}', size), "rows");
    expect(await none.before()).toEqual({ state: "RUNNING", tags: ["rows"] });
    expect(none.found).toBe(false);
    expect(await none.row(1000)).toBeNull();
  }
});

it("refuses a document that ends early, holds other than rows, or goes on after them", async () => {
  const outcome = async (text: string, size: number) => {
    const rows = new JsonRows(pieces(text, size), "rows");
    await rows.before();
    await read(rows);
    return rows.after();
  };
  for (const size of SIZES) {
    for (const text of [
      '{"rows":[["1"],["2"',
      '{"rows":[["1"],',
      '{"rows":[["1"]]',
      '{"rows":[1]}',
      '{"state":{"now":"done"',
      '[["1"]] x',
      '[["1"]][["2"]]',
      '{"rows":[["1"]],"rows":[["2"]]}',
      "<html>",
      "",
    ]) {
      await expect(outcome(text, size), `${text} by ${size}`).rejects.toThrow(SyntaxError);
    }
  }
});

it("holds a row within its limit and its run's room, and stops where it cannot", async () => {
  const long = `[["${"x".repeat(500)}"],["next"]]`;
  for (const size of [1, 64, 4096]) {
    const limited = new JsonRows(pieces(long, size), "rows");
    await limited.before();
    expect(await limited.row(100)).toBe(TOO_LONG);
    expect(await limited.row(100)).toBeNull();

    const room = new RecordingRoom(READ_SLACK * 2);
    const counted = new JsonRows(pieces(long, size), "rows", room);
    await counted.before();
    expect(await counted.row(1000)).toHaveLength(504);
    // A row is given back as it is returned, for the driver to count.
    expect(room.taken).toBe(0);
    expect(counted.held).toBe(0);
  }
  // Refused as its pieces are kept: dropped, with how much had arrived.
  const none = {
    held: Number.POSITIVE_INFINITY,
    taken: 0,
    first: () => true,
    turn: () => Promise.resolve(),
    ask: () => Promise.resolve(),
    take: (bytes: number) => bytes <= 0,
  };
  const dropped = new JsonRows(pieces(long, 64), "rows", none);
  await dropped.before();
  expect(await dropped.row(1000)).toBe(NO_ROOM);
  expect(dropped.dropped).toBe(63);
});
