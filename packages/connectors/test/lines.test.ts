import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { READ_SLACK } from "../src/batch-bytes.ts";
import { Lines, TOO_LONG } from "../src/lines.ts";
import { MESSAGE_BYTES } from "../src/message.ts";
import { RecordingRoom } from "./support/room.ts";

/** A stream of `text`, handed over in pieces of `size` bytes. */
function pieces(text: string, size: number): Readable {
  const bytes = Buffer.from(text, "utf8");
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += size) parts.push(bytes.subarray(at, at + size));
  return Readable.from(parts);
}

it("peeks at a line's start without reading it, however its pieces fall", async () => {
  const text = '{"row":[1]}\n{"exception":"no"}\n\nplain\nlast';
  for (const size of [1, 2, 5, 7, 13, 64]) {
    const lines = new Lines(pieces(text, size));
    expect((await lines.peek(13))?.toString()).toBe('{"row":[1]}');
    expect((await lines.peek(13))?.toString()).toBe('{"row":[1]}');
    expect(await lines.line(100)).toBe('{"row":[1]}');
    expect((await lines.peek(13))?.toString()).toBe('{"exception":');
    expect(await lines.message()).toEqual({ text: '{"exception":"no"}', bytes: 18 });
    expect((await lines.peek(13))?.toString()).toBe("");
    expect(await lines.line(100)).toBe("");
    expect((await lines.peek(3))?.toString()).toBe("pla");
    expect(await lines.line(100)).toBe("plain");
    expect((await lines.peek(13))?.toString()).toBe("last");
    expect(await lines.message()).toEqual({ text: "last", bytes: 4 });
    expect(await lines.peek(13)).toBeNull();
    expect(await lines.message()).toBeNull();
    expect(await lines.line(100)).toBeNull();
  }
});

it("keeps only the head of a message line and counts the rest, then reads on", async () => {
  const long = "é".repeat(600_000);
  for (const size of [1000, 65_536]) {
    const lines = new Lines(pieces(`${long}\nnext\n`, size));
    expect((await lines.peek(4))?.toString()).toBe("éé");
    const message = await lines.message();
    expect(message?.bytes).toBe(1_200_000);
    expect(Buffer.byteLength(message?.text ?? "")).toBeLessThanOrEqual(MESSAGE_BYTES);
    // Whole characters only at the cut.
    expect(message?.text).toBe("é".repeat(MESSAGE_BYTES / 2));
    expect(await lines.line(100)).toBe("next");
  }
});

it("still refuses a row's line past its limit", async () => {
  const lines = new Lines(pieces(`${"x".repeat(500)}\nnext\n`, 64));
  expect((await lines.peek(13))?.toString()).toBe("x".repeat(13));
  expect(await lines.line(100)).toBe(TOO_LONG);
});

it("gives a line at once only where all of it is there, begins as asked, and is within the limit", async () => {
  const start = Buffer.from('{"row":');
  const row = '{"row":["é"]}';
  const whole = new Lines(pieces(`${row}\n${row}\n{"progress":1}\n${row}`, 64));
  // Nothing is there before the first piece is waited for.
  expect(whole.arrived(start, 100)).toBeNull();
  await whole.peek(1);
  expect(whole.arrived(start, 13)).toBeNull();
  expect(whole.arrived(start, 14)).toBe(row);
  expect(whole.arrived(start, 14)).toBe(row);
  expect(whole.arrived(start, 100)).toBeNull();
  expect(await whole.line(100)).toBe('{"progress":1}');
  // The last has no end yet, as far as anyone can tell.
  expect(whole.arrived(start, 100)).toBeNull();
  expect(await whole.line(100)).toBe(row);
});

it("counts nothing in its run's room to look at a line, however its pieces fall", async () => {
  for (const size of [1, 2, 5, 64]) {
    const room = new RecordingRoom(0);
    const lines = new Lines(pieces('{"row":[1]}\nlast', size), room);
    expect((await lines.peek(13))?.toString()).toBe('{"row":[1]}');
    expect(room.taken).toBe(0);
    expect(await lines.line(100)).toBe('{"row":[1]}');
    expect((await lines.peek(13))?.toString()).toBe("last");
    expect(room.taken).toBe(0);
    expect(await lines.line(100)).toBe("last");
    // A line is given back as it is returned, for the driver to count its row.
    expect(room.taken).toBe(0);
    expect(room.peak).toBeLessThanOrEqual(11);
  }
});

it("reads a message on without room, and a row's line only with it", async () => {
  const room = new RecordingRoom(READ_SLACK, { grant: "refuse" });
  const lines = new Lines(pieces(`${"x".repeat(300_000)}\n{"row":2}\nrest`, 1000), room);
  // The run's rows hold the room: there is none to read another piece of a row with.
  room.take(1000);
  expect((await lines.message())?.bytes).toBe(300_000);
  expect(room.asks).toEqual([]);
  expect(room.taken).toBe(1000);
  // What the last piece already holds needs no reading on.
  expect((await lines.peek(13))?.toString()).toBe('{"row":2}');
  expect(await lines.line(100)).toBe('{"row":2}');
  // The rest of the line after it does: refused, the reading ends.
  await expect(lines.peek(13)).rejects.toThrow("no room");
  expect(lines.refused).toBe(true);
  expect(room.taken).toBe(1000);
});
