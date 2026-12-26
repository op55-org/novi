import { isStorable } from "@novi/core";
import { describe, expect, it } from "vitest";
import { queryFailed, redact, resourcesExhausted, unavailable } from "../src/errors.ts";
import { processorMs } from "./support/waiting.ts";

const bound = 16 * 1024;
describe("what an engine can put in an error", () => {
  it("hides credentials in several URLs, including punctuation in passwords", () => {
    expect(redact("via x+db.v1://a:b:/c@one and mysql://john:pw@two", [])).toBe(
      "via x+db.v1://a:[hidden]@one and mysql://john:[hidden]@two",
    );
    const plain = "a.a: a://host/path ://word:leave@here";
    expect(redact(plain, [])).toBe(plain);
    expect(redact("word pass pass", ["word", "pass"])).toBe("[hidden] [hidden] [hidden]");
  });
  it("scans a long sequence of possible schemes without trying each suffix", async () => {
    const text = "a.".repeat(40_000);
    let shown = "";
    // A few milliseconds; trying each suffix takes seconds.
    expect(
      await processorMs(() => {
        shown = redact(text, []);
      }),
    ).toBeLessThan(500);
    expect(shown).toBe(text);
  });
  it("bounds every detail and the words for a connection failure, in UTF-8 bytes", () => {
    const text = `${"é".repeat(bound)}!`;
    for (const shown of [
      queryFailed(text).details?.databaseMessage,
      resourcesExhausted("Too big", text).details?.databaseMessage,
      unavailable(text).message,
    ]) {
      expect(Buffer.byteLength(String(shown))).toBeLessThanOrEqual(bound);
      expect(String(shown).startsWith("éé")).toBe(true);
      expect(String(shown)).toMatch(/cut.*32769 bytes/);
      expect(String(shown)).not.toContain("�");
    }
  });
  it("keeps no part of credentials crossing the cut, even on an incomplete URL", () => {
    for (const prefix of ["", "db://user:"]) {
      const partial = "private".repeat(10);
      const text =
        "x".repeat(bound - partial.length - prefix.length - 1) +
        " " +
        prefix +
        partial +
        "rest@host";
      const secrets = prefix ? [] : [`${partial}rest`];
      const shown = queryFailed(text, { secrets }).details?.databaseMessage;
      expect(String(shown).includes("private")).toBe(false);
      expect(shown).toContain("cut");
    }
  });
  it("counts the original bytes even when hiding secrets makes the text longer", () => {
    const shown = String(
      queryFailed("word".repeat(4000), { secrets: ["word"] }).details?.databaseMessage,
    );
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(bound);
    expect(shown).toContain("16000 bytes");
  });
  it("quotes characters that cannot be saved as U+FFFD, so the failure itself can be", () => {
    for (const shown of [
      queryFailed('syntax error at "\0" or \ud83d').details?.databaseMessage,
      resourcesExhausted("Too big", 'syntax error at "\0" or \ud83d').details?.databaseMessage,
      unavailable('syntax error at "\0" or \ud83d').message,
    ]) {
      expect(isStorable(String(shown))).toBe(true);
      expect(shown).toContain('syntax error at "\ufffd" or \ufffd');
    }
    expect(queryFailed("é 😀\n").details?.databaseMessage).toBe("é 😀\n");
  });
});
