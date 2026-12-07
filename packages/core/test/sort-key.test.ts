import { describe, expect, it } from "vitest";
import {
  collectionRoutes,
  compareSortKeys,
  hasControlCharacters,
  MAX_SORT_KEY_BYTES,
  nameSortKey,
} from "../src/index.ts";

/** Names in the order the keys give them. */
const sorted = (names: readonly string[]) =>
  [...names].sort((a, b) => compareSortKeys(nameSortKey(a), nameSortKey(b)));

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("a name's sort key", () => {
  it.each([
    {
      what: "numbers by their value",
      order: ["Report 1", "Report 2", "Report 9", "Report 10", "Report 11", "Report 100"],
    },
    {
      what: "numbers past eight digits by their value",
      order: ["Batch 99999999", "Batch 100000000", "Batch 999999999", "Batch 1000000000"],
    },
    { what: "accents set aside", order: ["Adam", "Émile", "Eve", "Zoe", "Zoë Ł", "Zürich"] },
    { what: "case set aside", order: ["apple", "Banana", "cherry", "DATE"] },
    { what: "a shorter name before a longer one that starts with it", order: ["a", "a b", "ab"] },
    { what: "German", order: ["Strasse 1", "Straße 2", "Strasse 3"] },
    { what: "Greek", order: ["Άλφα", "βήτα", "Γάμμα", "δέλτα"] },
    { what: "Cyrillic", order: ["Анна", "борис", "Вера", "ёлка", "Жанна"] },
    { what: "Japanese, kana by their sound", order: ["あい", "かき", "がく", "さし"] },
    { what: "full-width digits as digits", order: ["Q2", "Ｑ１０"] },
  ])("orders $what", ({ order }) => {
    expect(sorted([...order].reverse())).toEqual(order);
    expect(sorted(order)).toEqual(order);
  });

  it("gives names that differ only by case or accent one order, by the name itself", () => {
    const names = ["émile", "Emile", "emile", "Émile", "EMILE"];
    const once = sorted(names);
    expect(sorted([...names].reverse())).toEqual(once);
    expect(once).toEqual(["EMILE", "Emile", "emile", "Émile", "émile"]);
    expect(nameSortKey("Report 07")).not.toBe(nameSortKey("Report 7"));
    expect(sorted(["Report 7", "Report 07", "Report 007"])).toEqual([
      "Report 007",
      "Report 07",
      "Report 7",
    ]);
  });

  it("is the same for the same text, and bounded however long or wide the name", () => {
    expect(nameSortKey("Orders by month")).toBe(nameSortKey("Orders by month"));
    for (const name of [
      "x".repeat(255),
      "€".repeat(255),
      "😀".repeat(127),
      "ﷺ".repeat(255),
      "9".repeat(255),
      "\u0001".repeat(255),
    ]) {
      expect(bytes(nameSortKey(name))).toBeLessThanOrEqual(MAX_SORT_KEY_BYTES);
    }
    // Whole characters only: a key never ends inside one.
    expect(nameSortKey("😀".repeat(200))).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it("compares as bytes do, beyond the Basic Multilingual Plane too", () => {
    expect(compareSortKeys("￿", "😀")).toBe(-1);
    expect(compareSortKeys("a", "a")).toBe(0);
    expect(compareSortKeys("a", "ab")).toBe(-1);
  });
});

describe("a name", () => {
  it("holds no control characters", () => {
    expect(hasControlCharacters("Orders\nby month")).toBe(true);
    expect(hasControlCharacters("Orders\u0085")).toBe(true);
    expect(hasControlCharacters("Orders by month")).toBe(false);
    const made = collectionRoutes.create.body?.safeParse({
      name: "\u0001".repeat(10),
      parentId: "00000000-0000-7000-8000-000000000010",
    });
    expect(made?.success).toBe(false);
    expect(made?.error?.issues[0]?.message).toBe(
      "A name cannot hold line breaks, tabs, or other control characters.",
    );
  });
});
