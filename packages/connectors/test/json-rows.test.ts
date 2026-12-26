import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { READ_SLACK } from "../src/batch-bytes.ts";
import { exactNumbers, isRawNumber, rawNumber } from "../src/exact-json.ts";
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

it("takes for its rows, and skips, only what is at the path itself, and nothing in a list on the way", async () => {
  const options = {
    rows: ["result", "rows"],
    skip: [["error", "deep"]],
    documentBytes: 1000,
  };
  // Each holds rows by the same keys, with a list around one of the objects.
  for (const document of [
    { result: [{ rows: [[1]] }] },
    { result: [[{ rows: [[1]] }]] },
    [{ result: { rows: [[1]] } }],
    { result: { rows: null }, others: [{ result: { rows: [[1]] } }] },
    { error: [{ deep: [1] }], result: {} },
  ]) {
    for (const size of SIZES) {
      const rows = new JsonRows(pieces(JSON.stringify(document), size), options);
      expect(await all(rows)).toEqual([]);
      expect(rows.found).toBe(false);
      expect(await rows.rest()).toEqual(document);
    }
  }
  // One in a list beside the rows is neither them nor a second list of them.
  const beside = '{"others":[{"result":{"rows":[[1]]}}],"result":{"rows":[[2]]}}';
  const rows = new JsonRows(pieces(beside, 5), options);
  expect(await all(rows)).toEqual(["[2]"]);
  expect(await rows.rest()).toEqual({
    others: [{ result: { rows: [[1]] } }],
    result: { rows: [] },
  });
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

/** What `text` says around its rows, with what is at `skipped` skipped; however its pieces fall, the same. */
async function around(text: string): Promise<unknown> {
  const answers: unknown[] = [];
  for (let size = 1; size <= Buffer.byteLength(text); size++) {
    const rows = new JsonRows(pieces(text, size), {
      rows: ["data"],
      skip: [["skipped"], ["more", "skipped"]],
      documentBytes: 1000,
    });
    answers.push(
      await all(rows)
        .then(() => rows.rest())
        .catch((error: unknown) => error),
    );
  }
  const [first] = answers;
  if (first instanceof Error) {
    for (const each of answers) expect(each, text).toBeInstanceOf(UnreadableAnswer);
    throw first;
  }
  for (const each of answers) expect(each, text).toEqual(first);
  return first;
}

it("skips exactly one value, and reads what follows it, however its pieces fall", async () => {
  for (const value of [
    "[]",
    "{}",
    "[ ]",
    "{ }",
    "null",
    "true",
    "-0.5e+10",
    "12345678901234567890123",
    '""',
    '"a, \\"b\\" ] } \\\\"',
    '"\\u00e9\\n\\/ é 😀"',
    '[1, "]", {"a" : [null, {"b":{}}], "error": 1}, [[]], -2.5]',
    `${"[".repeat(5000)}${"]".repeat(5000)}`,
  ]) {
    // Around a value that long, a few ways to cut it are enough.
    const text = (skipped: string) =>
      `{"id":"q", "skipped" : ${skipped} , "more":{"skipped":${skipped}},"error":{"message":"no"}}`;
    const expected = { id: "q", skipped: null, more: { skipped: null }, error: { message: "no" } };
    if (value.length < 1000) {
      expect(await around(text(value))).toEqual(expected);
      continue;
    }
    const rows = new JsonRows(pieces(text(value), 777), {
      rows: ["data"],
      skip: [["skipped"], ["more", "skipped"]],
      documentBytes: 1000,
    });
    expect(await rows.rest()).toEqual(expected);
  }
});

it.each([
  // What follows would be taken for a part of it, and the error read past.
  ["no comma after it", '{"skipped":[] "error":{"message":"no"}}'],
  ["no comma after a word", '{"skipped":null "error":1}'],
  ["no comma after a text", '{"skipped":"a" "error":1}'],
  ["no comma after it, inside", '{"more":{"skipped":{} "error":1}}'],
  ["two values", '{"skipped":[][],"error":1}'],
  ["two words", '{"skipped":1 2,"error":1}'],
  ["a word that is none", '{"skipped":nil,"error":1}'],
  ["a number that is none", '{"skipped":01,"error":1}'],
  ["a number without an end", '{"skipped":1.,"error":1}'],
  ["no value", '{"skipped":,"error":1}'],
  ["no value at the end", '{"error":1,"skipped":}'],
  ["values without a comma in it", '{"skipped":[1 2],"error":1}'],
  ["texts without a comma in it", '{"skipped":["a""b"],"error":1}'],
  ["a comma with nothing after it", '{"skipped":[1,],"error":1}'],
  ["a comma with nothing before it", '{"skipped":[,1],"error":1}'],
  ["a colon in an array", '{"skipped":["a":1],"error":1}'],
  ["a key without a value", '{"skipped":{"a"},"error":1}'],
  ["a key that is no text", '{"skipped":{a:1},"error":1}'],
  ["a key without a colon", '{"skipped":{"a" 1},"error":1}'],
  ["members without a comma", '{"skipped":{"a":1 "b":2},"error":1}'],
  ["a comma with no member after it", '{"skipped":{"a":1,},"error":1}'],
  ["an array an object's end closes", '{"skipped":[1},"error":1}'],
  ["an object an array's end closes", '{"skipped":{"a":1],"error":1}'],
  ["an escape there is none of", '{"skipped":"\\x","error":1}'],
  ["half an escape", '{"skipped":"\\u12","error":1}'],
  ["a line's end in a text", '{"skipped":"a\nb","error":1}'],
  ["no end", '{"skipped":[1,2'],
  ["a text without an end", '{"skipped":"a'],
])("refuses an answer in which what is skipped has %s", async (_, text) => {
  await expect(around(text)).rejects.toThrow(UnreadableAnswer);
});

it("refuses an answer that names a key twice, the second of which would hide the first", async () => {
  for (const text of [
    '{"error":{"message":"no"},"error":null}',
    '{"error":1,"\\u0065rror":null}',
    '{"stats":{"state":"FAILED","state":"FINISHED"}}',
    '{"skipped":1,"skipped":2}',
  ]) {
    await expect(around(text), text).rejects.toThrow(/names something twice/);
  }
  expect(await around('{"a":{"id":1},"b":[{"id":1},{"id":1}],"id":1}')).toMatchObject({ id: 1 });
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

it("keeps each number as the text it was written as, and writes digits as a number", () => {
  const [whole, decimal, small, text] = exactNumbers(
    '[12345678901234567890, 0.10, 1e-7, "1"]',
  ) as unknown[];
  for (const [value, written] of [
    [whole, "12345678901234567890"],
    [decimal, "0.10"],
    [small, "1e-7"],
  ] as const) {
    expect(isRawNumber(value) && value.rawJSON).toBe(written);
  }
  expect(isRawNumber(text)).toBe(false);
  expect(JSON.stringify([rawNumber("-9007199254740993")])).toBe("[-9007199254740993]");
  expect(() => rawNumber("1, 2")).toThrow(TypeError);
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
