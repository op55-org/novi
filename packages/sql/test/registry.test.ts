import { SQL_LANGUAGE } from "@novi/core";
import { builtinFunctions } from "@novi/query";
import { describe, expect, it, vi } from "vitest";
import { supportedFunctions } from "../src/index.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import registered from "./engines/registered.json" with { type: "json" };
import { forEachDialect } from "./engines.ts";

/**
 * The engines the compiler's tests run on are the server's: one descriptor
 * for each dialect an engine the server registers writes in
 * (`engines/registered.json`, written from the server's registry by
 * `pnpm fixtures`). An engine left out of the list, or one the server
 * dropped, fails here rather than passing with fewer cases.
 */

describe("the engines the tests run on", () => {
  it("are one for each dialect of the engines the server registers", () => {
    const server = [
      ...new Set(registered.flatMap((engine) => (engine.dialect === null ? [] : [engine.dialect]))),
    ].sort();
    expect(DESCRIPTORS.map((descriptor) => descriptor.id).sort()).toEqual(server);
  });

  it("each list the languages the server's engines of their dialect take, their SQL first", () => {
    for (const descriptor of DESCRIPTORS) {
      const server = registered
        .filter((engine) => engine.dialect === descriptor.id && !engine.synced)
        .map((engine) => engine.languages.map((language) => language.id));
      const own = descriptor.languages.map((language) =>
        "target" in language ? language.id : SQL_LANGUAGE,
      );
      expect({ id: descriptor.id, languages: server }).toEqual({
        id: descriptor.id,
        languages: server.map(() => own),
      });
      expect(descriptor.languages[0]).toBe(descriptor.dialect);
    }
  });

  it("each describe the dialect of their id, and name each engine they run on once", () => {
    for (const descriptor of DESCRIPTORS) {
      expect({ id: descriptor.id, dialect: descriptor.dialect.id }).toEqual({
        id: descriptor.id,
        dialect: descriptor.id,
      });
      expect(descriptor.instances.length).toBeGreaterThan(0);
    }
    const names = DESCRIPTORS.flatMap((descriptor) =>
      descriptor.instances.map((each) => each.name),
    );
    expect(new Set(names).size).toBe(names.length);
  });
});

forEachDialect((descriptor) => {
  describe("the registry's functions", () => {
    it("are all offered but those the engine is said to lack, each with why", () => {
      const functions = builtinFunctions();
      const supported = supportedFunctions(descriptor.dialect, functions);
      const left = functions
        .list()
        .map((def) => def.name)
        .filter((name) => !supported.has(name))
        .sort();
      expect(left).toEqual(Object.keys(descriptor.differences.lacks ?? {}).sort());
      for (const reason of Object.values(descriptor.differences.lacks ?? {})) {
        expect(reason.length).toBeGreaterThan(0);
      }
      // And of every type but those it is said to withhold them from.
      const withholds = Object.entries(descriptor.differences.withholds ?? {});
      expect(descriptor.dialect.withheld ?? {}).toEqual(
        Object.fromEntries(withholds.map(([name, { types }]) => [name, types])),
      );
      for (const [name, { why }] of withholds) {
        expect(supported.has(name)).toBe(true);
        expect(why.length).toBeGreaterThan(0);
      }
    });
  });
});

describe("loading the dialects", () => {
  it("goes through no alphabet, which every server's start would pay for", async () => {
    const letters = vi.spyOn(String, "fromCodePoint");
    try {
      vi.resetModules();
      await import("../src/index.ts");
      // A table of cases tries each of 131,072 characters.
      expect(letters.mock.calls.length).toBeLessThan(1000);
    } finally {
      letters.mockRestore();
    }
  });
});
