import { describe, expect, it } from "vitest";
import { en } from "../src/i18n/en.ts";
import { createTranslator } from "../src/i18n/translate.ts";

describe("t", () => {
  const t = createTranslator("en", en);

  it("returns a source without an entry as written", () => {
    expect(t("Save question")).toBe("Save question");
  });

  it("fills in values by name", () => {
    expect(t("Moved {name} to the trash", { name: "Sales" })).toBe("Moved Sales to the trash");
    expect(t("{a} and {b}", { a: "x", b: "y" })).toBe("x and y");
  });

  it("writes numbers for the locale", () => {
    expect(t("Showing the first {count} rows", { count: 2000 })).toBe(
      "Showing the first 2,000 rows",
    );
  });

  it("leaves a placeholder without a value as it is", () => {
    expect(t("Hello, {name}")).toBe("Hello, {name}");
    expect(t("Hello, {name}", { other: "x" })).toBe("Hello, {name}");
  });

  it("chooses the plural form by count", () => {
    expect(t("{count} rows", { count: 1 })).toBe("1 row");
    expect(t("{count} rows", { count: 0 })).toBe("0 rows");
    expect(t("{count} rows", { count: 2000 })).toBe("2,000 rows");
  });

  it("uses the other form when no count is given", () => {
    expect(t("{count} rows")).toBe("{count} rows");
  });

  it("uses the locale's plural categories", () => {
    // Croatian has one, few, and other.
    const hr = createTranslator("hr", {
      "{count} rows": { one: "{count} redak", few: "{count} retka", other: "{count} redaka" },
    });
    expect(hr("{count} rows", { count: 1 })).toBe("1 redak");
    expect(hr("{count} rows", { count: 3 })).toBe("3 retka");
    expect(hr("{count} rows", { count: 5 })).toBe("5 redaka");
    expect(hr("{count} rows", { count: 21 })).toBe("21 redak");
  });

  it("writes a name every object answers to as any other text", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(t(name)).toBe(name);
      expect(t("Moved {name} to the trash", { name })).toBe(`Moved ${name} to the trash`);
    }
  });

  it("translates through the catalog", () => {
    const de = createTranslator("de", { "Save question": "Frage speichern" });
    expect(de("Save question")).toBe("Frage speichern");
    expect(de("Untranslated")).toBe("Untranslated");
  });
});
