import { describe, expect, it } from "vitest";
import { asItLooks } from "../src/index.ts";

describe("a name as it looks", () => {
  it.each([
    ["a joiner", "Stock", "Stock\u200d"],
    ["a non-joiner", "Stock", "Sto\u200cck"],
    ["a variation selector", "Stock", "Stock\ufe0f"],
    ["a soft hyphen", "Stock", "Sto\u00adck"],
    ["a grapheme joiner", "Stock", "Stock\u034f"],
    ["marks of direction", "Stock", "\u2067Stock\u2069"],
    ["a byte order mark", "Stock", "\ufeffStock"],
    ["a control character", "Stock", "Stock\u0000"],
    ["a non-breaking blank", "Home City", "Home\u00a0City"],
    ["a narrow blank", "Home City", "Home\u202fCity"],
    ["a blank that is a letter", "Home City", "Home\u3164City"],
    ["a tab", "Home City", "Home\tCity"],
    ["two blanks", "Home City", "Home  City"],
    ["blanks at the ends", "Stock", " Stock\u00a0"],
    ["an accent of its own", "Caf\u00e9", "Cafe\u0301"],
    ["a joiner before an accent", "Caf\u00e9", "Cafe\u200d\u0301"],
    ["nothing drawn at all", "", "\u200d\u00a0"],
  ])("is the same with %s", (_, one, other) => {
    expect(asItLooks(other)).toBe(asItLooks(one));
    expect(asItLooks(one)).toBe(one);
  });

  it.each([
    ["Stock", "stock"],
    ["Home City", "HomeCity"],
    ["a, b", "a,b"],
    ["\u0645\u062e\u0632\u0648\u0646", "\u0645\u062e\u0632\u0646"],
    // A sign Unicode counts among its format characters, and draws.
    ["\u06dd1", "1"],
  ])("differs between %j and %j", (one, other) => {
    expect(asItLooks(one)).not.toBe(asItLooks(other));
  });
});
