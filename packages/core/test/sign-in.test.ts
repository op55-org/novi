import { describe, expect, it } from "vitest";
import {
  canSendPassword,
  emailDomainSchema,
  emailSchema,
  MAX_RETURN_PATH,
  normalizeEmail,
  safeReturnPath,
} from "../src/index.ts";

/** Where a browser on a site goes when told to go to `location`. */
const resolved = (location: string, from = "https://novi.example/some/page") =>
  new URL(location, from);

describe("safeReturnPath", () => {
  it("keeps a path of this site, with its query and fragment", () => {
    expect(safeReturnPath("/dashboards/1")).toBe("/dashboards/1");
    expect(safeReturnPath("/collection/abc?tab=2#top")).toBe("/collection/abc?tab=2#top");
    expect(safeReturnPath("/a?next=//evil.example")).toBe("/a?next=//evil.example");
    expect(safeReturnPath("/a#//evil.example")).toBe("/a#//evil.example");
    expect(safeReturnPath("/x/../dashboards")).toBe("/dashboards");
    expect(safeReturnPath("/@evil.example")).toBe("/@evil.example");
    expect(safeReturnPath("/%7Euser")).toBe("/~user");
  });

  // Every shape the URL standard resolves from a path-looking string to another host.
  const leaving = [
    "//evil.example",
    "/.//evil.example",
    "/.//evil.example/landing",
    "/..//evil.example/x",
    "/x/..//evil.example",
    "/x/../..//evil.example",
    "/%2e//evil.example",
    "/%2E%2E//evil.example",
    "/%2e%2e/%2e%2e//evil.example",
    "/./%2f/evil.example",
    "/%2f%2fevil.example",
    "/%2F/evil.example",
    "/%5cevil.example",
    "/%5C%5Cevil.example",
    "/\\evil.example",
    "/\\/evil.example",
    "\\\\evil.example",
    "/.//evil.example\\@x",
    "/\tevil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "/ /evil.example",
    "/%09/evil.example",
    "/%0a/evil.example",
    "/%00/evil.example",
    "//user:pass@evil.example/",
    "//user@evil.example",
    "https://evil.example/",
    "http:evil.example",
    "javascript:alert(1)",
    "evil.example",
    "",
  ];
  it.each(leaving)("refuses %j, which could leave the site", (next) => {
    expect(safeReturnPath(next)).toBeUndefined();
  });

  it("never sends round to a sign-in or setup page", () => {
    for (const next of [
      "/auth",
      "/auth/sign-in",
      "/./auth/sign-in",
      "/x/../auth/sign-in",
      "/%61uth/sign-in",
      "/setup",
      "/setup/x",
    ]) {
      expect(safeReturnPath(next)).toBeUndefined();
    }
  });

  it("answers a path that stays on the site wherever it is read, and is its own answer again", () => {
    const tries = [
      "/dashboards/1",
      "/.;/evil.example",
      "/a/./b/../c?x=%2F%2Fevil#y",
      "/q?next=%2F%2Fevil.example",
      "/%25/x",
      '/<b>"x"',
      "/a b",
      "/ünïcode/päth",
      ...leaving,
    ];
    for (const next of tries) {
      const path = safeReturnPath(next);
      if (path === undefined) continue;
      expect(safeReturnPath(path)).toBe(path);
      for (const from of ["https://novi.example/", "https://novi.example/a/b/c", "http://h:8/x"]) {
        expect(resolved(path, from).origin).toBe(new URL(from).origin);
      }
    }
  });

  it("refuses what is not text or is too long", () => {
    expect(safeReturnPath(undefined)).toBeUndefined();
    expect(safeReturnPath(["/a"])).toBeUndefined();
    expect(safeReturnPath(`/${"a".repeat(MAX_RETURN_PATH - 1)}`)).toBeDefined();
    expect(safeReturnPath(`/${"a".repeat(MAX_RETURN_PATH)}`)).toBeUndefined();
  });
});

describe("email addresses", () => {
  it("fold ASCII letters and nothing else", () => {
    expect(normalizeEmail("Kate@Example.COM")).toBe("kate@example.com");
    // The Kelvin sign (U+212A) is folded to `k` by Unicode, which would make it another's address.
    expect(normalizeEmail("Kate@example.com")).toBe("Kate@example.com");
    expect(normalizeEmail("KATE@exKample.com")).toBe("KATE@exKample.com");
    expect(normalizeEmail("katıe@EXAMPLE.com")).toBe("katıe@EXAMPLE.com");
    expect(normalizeEmail("ｋate@example.com")).toBe("ｋate@example.com");
  });

  it("are taken only as ASCII with a named domain", () => {
    const parse = (text: string) => emailSchema.safeParse(text);
    expect(parse("KATE@EXAMPLE.COM").data).toBe("kate@example.com");
    expect(parse("kate+x@example.com").data).toBe("kate+x@example.com");
    for (const text of [
      "Kate@example.com",
      "kate@exKample.com",
      "katıe@example.com",
      "ｋａｔｅ@example.com",
      "kate@example.com.",
      " kate@example.com",
      '<img/src=x>@"onerror=alert(1)',
      "kate@localhost",
      "‮kate@example.com",
    ]) {
      expect(parse(text).success).toBe(false);
    }
  });

  it("domains fold ASCII letters only", () => {
    expect(emailDomainSchema.parse(" Example.COM ")).toBe("example.com");
    expect(emailDomainSchema.safeParse("Kexample.com").success).toBe(false);
    expect(emailDomainSchema.safeParse("example.com.").success).toBe(false);
  });
});

describe("canSendPassword", () => {
  it.each([
    ["none", ""],
    ["a space", " "],
    ["blanks", " \t\n\u3000"],
    ["a soft hyphen", "\u00ad"],
    ["characters that show nothing", "\u200b\u2060\ufeff\u034f"],
    ["a NUL", "\0"],
    ["one ended by a NUL", "secret\0"],
    ["half a character", "\ud83d"],
  ])("refuses one a directory could take for none: %s", (_name, password) => {
    expect(canSendPassword(password)).toBe(false);
  });

  it.each(["x", " x ", "correct horse", "\u200bx", "\u{1f434}", "p\u00e4ss"])(
    "takes any other, blanks and all: %j",
    (password) => {
      expect(canSendPassword(password)).toBe(true);
    },
  );
});
