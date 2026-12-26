import { SQL_LANGUAGE } from "@novi/core";
import { builtinFunctions } from "@novi/query";
import { describe, expect, it } from "vitest";
import { supportedFunctions } from "../src/index.ts";
import { DESCRIPTORS, EXAMPLES, REGISTERED } from "./engines/index.ts";
import registered from "./engines/registered.json" with { type: "json" };
import { type Engine, forEachDialect, openAll } from "./engines.ts";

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
    expect(REGISTERED.map((descriptor) => descriptor.id).sort()).toEqual(server);
  });

  it("hold the examples apart from the server's engines", () => {
    const ids = registered.flatMap((engine) => [engine.id, engine.dialect]);
    for (const example of EXAMPLES) {
      expect({ id: example.id, registered: ids.includes(example.id) }).toEqual({
        id: example.id,
        registered: false,
      });
    }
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

  it("are closed where their tables cannot be made, with those opened beside them", async () => {
    const [descriptor] = DESCRIPTORS;
    if (descriptor === undefined) throw new Error("No engine is registered.");
    const closed: string[] = [];
    /** An engine that only makes tables: the first it is asked for, or none. */
    const instance = (name: string, makes: boolean, closes = true) => ({
      name,
      open: async () =>
        ({
          name,
          descriptor,
          create: async () => {
            if (!makes) throw new Error(`${name} makes no table.`);
          },
          close: async () => {
            closed.push(name);
            if (!closes) throw new Error(`${name} does not close.`);
          },
        }) as unknown as Engine,
    });
    const well = await openAll([instance("a", true), instance("b", true)]);
    expect(well.engines.map(({ name }) => name)).toEqual(["a", "b"]);
    expect(closed).toEqual([]);
    await expect(openAll([instance("a", true), instance("b", false)])).rejects.toThrow(
      "b makes no table.",
    );
    expect(closed.sort()).toEqual(["a", "b"]);
    await expect(openAll([instance("c", false, false)])).rejects.toMatchObject({
      errors: [{ message: "c makes no table." }, { message: "c does not close." }],
    });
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
