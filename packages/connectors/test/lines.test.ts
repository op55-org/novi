import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { Lines, TOO_LONG } from "../src/lines.ts";
import { MESSAGE_BYTES } from "../src/message.ts";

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
