import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { READ_SLACK } from "../src/batch-bytes.ts";
import { JsonRows, UnreadableAnswer } from "../src/json-rows.ts";
import { NO_ROOM, TOO_LONG } from "../src/lines.ts";
import { RecordingRoom } from "./support/room.ts";

/** A stream of `text`, handed over in pieces of `size` bytes. */
function pieces(text: string, size: number): Readable {
  const bytes = Buffer.from(text, "utf8");
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += size) parts.push(bytes.subarray(at, at + size));
  return Readable.from(parts);
}

const SIZES = [1, 2, 3, 7, 64, 100_000];

/** Every row of `rows`, each within 1,000 bytes. */
async function all(rows: JsonRows): Promise<(string | symbol)[]> {
  const read: (string | symbol)[] = [];
  for (let row = await rows.next(1000); row !== null; row = await rows.next(1000)) read.push(row);
  return read;
}

it("reads a document's rows one at a time, and the document around them, however its pieces fall", async () => {
  const text = `{ "id": "q}1", "columns": [{"name": "a \\"data\\"", "data": [[9]]}],
    "data" : [ [1, "],[", null] , [12345678901234567890, "é\\\\", {"x": [1]}], [] ],
    "stats": {"state": "RUNNING", "rootStage": {"deep": ["}", {"a": 1}]}, "bytes": 5}, "nextUri": "/n" }\n`;
  for (const size of SIZES) {
    const rows = new JsonRows(pieces(text, size), {
      rows: ["data"],
      skip: [["stats", "rootStage"]],
      documentBytes: 1000,
    });
    const columns = [{ name: 'a "data"', data: [[9]] }];
    expect(await rows.head()).toEqual({ id: "q}1", columns, data: [] });
    expect(await all(rows)).toEqual([
      '[1, "],[", null]',
      '[12345678901234567890, "é\\\\", {"x": [1]}]',
      "[]",
    ]);
    expect(await rows.next(1000)).toBeNull();
    expect(await rows.rest()).toEqual({
      id: "q}1",
      columns,
      data: [],
      stats: { state: "RUNNING", rootStage: null, bytes: 5 },
      nextUri: "/n",
    });
  }
});

it("finds rows inside the document, and objects as rows", async () => {
  const text =
    '{"UpdateCount":0,"Rows":[1],"ResultSet":{"Meta":{"Rows":[2]},"Rows":[{"Data":[{}]},{"Data":[]}],"More":true},"NextToken":"t"}';
  for (const size of SIZES) {
    const rows = new JsonRows(pieces(text, size), {
      rows: ["ResultSet", "Rows"],
      documentBytes: 1000,
    });
    expect(await rows.head()).toEqual({
      UpdateCount: 0,
      Rows: [1],
      ResultSet: { Meta: { Rows: [2] }, Rows: [] },
    });
    expect(await all(rows)).toEqual(['{"Data":[{}]}', '{"Data":[]}']);
    expect(await rows.rest()).toMatchObject({ ResultSet: { More: true }, NextToken: "t" });
  }
});

it("reads a document without rows, or with none in it", async () => {
  for (const [text, document] of [
    ['{"error":{"message":"no","deep":[1,"]"]}}', { error: { message: "no", deep: null } }],
    ['{"data":null,"nextUri":"n"}', { data: null, nextUri: "n" }],
    ['{"data":[ ],"nextUri":"n"}', { data: [], nextUri: "n" }],
    ['{"error":{"deep":"a,b}","last":1}}', { error: { deep: null, last: 1 } }],
  ] as const) {
    for (const size of SIZES) {
      const rows = new JsonRows(pieces(text, size), {
        rows: ["data"],
        skip: [["error", "deep"]],
        documentBytes: 1000,
      });
      expect(await all(rows)).toEqual([]);
      expect(await rows.rest()).toEqual(document);
    }
  }
});

it("refuses an answer that is not such a document", async () => {
  const read = async (text: string, size = 5) => {
    const rows = new JsonRows(pieces(text, size), { rows: ["data"], documentBytes: 100 });
    await all(rows);
    return rows.rest();
  };
  for (const text of [
    "",
    "<html>no</html>",
    '{"data":[[1],[2]',
    '{"data":[[1],[2',
    '{"data":[[1],2]}',
    '{"data":[[1]],"next":',
    '{"data":[[1]],"next":"a"',
  ]) {
    await expect(read(text), text).rejects.toThrow(UnreadableAnswer);
  }
  // What is around the rows is bounded; the rows and what is skipped are not counted in it.
  await expect(read(`{"id":"${"x".repeat(200)}","data":[]}`)).rejects.toThrow(UnreadableAnswer);
  const rows = `[${Array.from({ length: 100 }, () => "[1,2,3]").join(",")}]`;
  expect(await read(`{"data":${rows},"id":"x"}`)).toEqual({ data: [], id: "x" });
});

it("reads rows only from one list of them, each a comma apart from the next", async () => {
  for (const text of [
    '{"data":[[1] [2]]}',
    '{"data":[[1][2]]}',
    '{"data":[[1],,[2]]}',
    '{"data":[,[1]]}',
    '{"data":[[1],]}',
    '{"data":[[1],"a",[2]]}',
    '{"data":[null]}',
    '{"data":{"0":[1]}}',
    '{"data":"[[1]]"}',
    '{"data":1}',
    '{"data":nothing}',
    '{"data":}',
    '{"data":[[1]],"data":[[2]]}',
    '{"data":null,"data":[[2]]}',
    '{"data":[[1]],"data":null}',
    '{"skipped":,"data":[[1]]}',
    '{"data":[[1]],"skipped":}',
  ]) {
    for (const size of SIZES) {
      const rows = new JsonRows(pieces(text, size), {
        rows: ["data"],
        skip: [["skipped"]],
        documentBytes: 1000,
      });
      const read = all(rows).then(() => rows.rest());
      await expect(read, `${text} in pieces of ${size}`).rejects.toThrow(UnreadableAnswer);
    }
  }
});

it("says whether it found a list of rows, be it an empty one", async () => {
  for (const [text, found] of [
    ['{"data":[[1]],"id":1}', true],
    ['{"data":[],"id":1}', true],
    ['{"data":null,"id":1}', false],
    ['{"id":1}', false],
  ] as const) {
    const rows = new JsonRows(pieces(text, 5), { rows: ["data"], documentBytes: 1000 });
    await all(rows);
    await rows.rest();
    expect(rows.found, text).toBe(found);
  }
});

it("refuses values nested deeper than it reads, in a row and around the rows", async () => {
  const nested = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;
  const read = async (text: string) => {
    const rows = new JsonRows(pieces(text, 64), { rows: ["data"], documentBytes: 1_000_000 });
    const taken: unknown[] = [];
    // More than any of these rows holds.
    const limit = 1_000_000;
    for (let row = await rows.next(limit); row !== null; row = await rows.next(limit)) {
      taken.push(row);
    }
    await rows.rest();
    return taken;
  };
  expect(await read(`{"data":[${nested(100)}],"id":${nested(99)}}`)).toEqual([nested(100)]);
  for (const text of [
    `{"data":[${nested(101)}]}`,
    `{"id":${nested(100)},"data":[]}`,
    // Whatever parses such text would run out of stack.
    `{"data":[${nested(200_000)}]}`,
    `{"id":${nested(200_000)},"data":[]}`,
  ]) {
    await expect(read(text)).rejects.toThrow(/nested deeper/);
  }
});

it("takes in no row past its limit, and reads nothing after it", async () => {
  const stream = pieces(`{"data":[[1],["${"x".repeat(500)}"],[2]]}`, 64);
  const rows = new JsonRows(stream, { rows: ["data"], documentBytes: 1000 });
  expect(await rows.next(100)).toBe("[1]");
  expect(await rows.next(100)).toBe(TOO_LONG);
  expect(await rows.next(100)).toBeNull();
  expect(stream.destroyed).toBe(true);
});

it("counts a row in its run's room as its pieces are kept, and gives it back", async () => {
  const text = `{"data":[["${"x".repeat(300)}"],["${"y".repeat(300)}"]],"nextUri":"n"}`;
  const room = new RecordingRoom(0);
  const rows = new JsonRows(pieces(text, 50), { rows: ["data"], documentBytes: 1000 }, room);
  expect(await rows.next(1000)).toBe(`["${"x".repeat(300)}"]`);
  expect(room.taken).toBe(0);
  expect(room.peak).toBeGreaterThan(200);
  expect(room.peak).toBeLessThanOrEqual(304);
  expect(await rows.next(1000)).toBe(`["${"y".repeat(300)}"]`);
  expect(await rows.next(1000)).toBeNull();
  expect(await rows.rest()).toEqual({ data: [], nextUri: "n" });
  expect(room.taken).toBe(0);
});

it("waits for room before it reads a row on, and ends with the room's refusal", async () => {
  const room = new RecordingRoom(READ_SLACK, { grant: "refuse" });
  const rows = new JsonRows(
    pieces(`{"id":"${"x".repeat(400)}","data":[[1],["${"y".repeat(400)}"]]}`, 100),
    { rows: ["data"], documentBytes: 1000 },
    room,
  );
  room.take(1000);
  // The document around the rows is no row, and waits for no room.
  expect(await rows.head()).toMatchObject({ data: [] });
  expect(room.asks).toEqual([]);
  await expect(all(rows)).rejects.toThrow("no room");
  expect(room.taken).toBe(1000);
});

it("drops a row its room cannot take, and says how much of it had arrived", async () => {
  const room = new RecordingRoom(READ_SLACK, { grant: "refuse" });
  const text = `{"data":[["${"y".repeat(READ_SLACK * 2)}"]]}`;
  const rows = new JsonRows(
    pieces(text, READ_SLACK + 100),
    { rows: ["data"], documentBytes: 1000 },
    room,
  );
  expect(await rows.next(READ_SLACK * 4)).toBe(NO_ROOM);
  expect(rows.dropped).toBeGreaterThan(READ_SLACK);
  expect(room.taken).toBe(0);
});

it("reads a document that is itself the rows, and refuses what is no list of them", async () => {
  const read = async (text: string, size: number) => {
    const rows = new JsonRows(pieces(text, size), { rows: [], documentBytes: 1000 });
    const taken = await all(rows);
    return { taken, rest: await rows.rest(), found: rows.found };
  };
  for (const size of SIZES) {
    expect(await read(' [ ["1", "],["], [null] ]\n', size)).toEqual({
      taken: ['["1", "],["]', "[null]"],
      rest: [],
      found: true,
    });
    expect(await read("[]", size)).toEqual({ taken: [], rest: [], found: true });
    for (const text of [
      "",
      '[["1"]["2"]]',
      '[["1"],,["2"]]',
      '[["1"],]',
      '[,["1"]]',
      '[["1"]',
      '[["1"],1]',
      '[["1"]] [["2"]]',
      '[["1"]]]',
      '{"rows":[["1"]]}',
      "<html></html>",
    ]) {
      await expect(read(text, size), `${text} in pieces of ${size}`).rejects.toThrow(
        UnreadableAnswer,
      );
    }
  }
});
