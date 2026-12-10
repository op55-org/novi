import { describe, expect, it } from "vitest";
import { linkToken, safeNext } from "../src/features/auth/next.ts";

describe("safeNext", () => {
  it.each([
    ["/collection/abc?x=1#y", "/collection/abc?x=1#y"],
    ["/", "/"],
    ["https://evil.example/", undefined],
    ["//evil.example/", undefined],
    ["/\\evil.example", undefined],
    // Shapes a browser resolves to another host from a path-looking string.
    ["/.//evil.example", undefined],
    ["/x/..//evil.example", undefined],
    ["/%2e//evil.example", undefined],
    ["/%2f/evil.example", undefined],
    ["javascript:alert(1)", undefined],
    ["/auth/sign-in", undefined],
    ["/setup", undefined],
    [42, undefined],
    [undefined, undefined],
  ])("%s gives %s", (input, expected) => {
    expect(safeNext(input)).toBe(expected);
  });
});

describe("linkToken", () => {
  it("reads the token from a link's fragment", () => {
    expect(linkToken("#token=abcdefghijklmnop_-1234")).toBe("abcdefghijklmnop_-1234");
    expect(linkToken("token=abcdefghijklmnop")).toBe("abcdefghijklmnop");
  });

  it("refuses what is not a token", () => {
    expect(linkToken("")).toBeNull();
    expect(linkToken("#token=short")).toBeNull();
    expect(linkToken("#token=has spaces in it okay")).toBeNull();
    expect(linkToken("#other=abcdefghijklmnop")).toBeNull();
  });
});
