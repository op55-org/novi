import { describe, expect, it } from "vitest";
import { EXAMPLES, REGISTERED } from "./engines/index.ts";
import registered from "./support/registered.json" with { type: "json" };

/**
 * The engines the drivers' tests run on are the engines the server
 * registers (`support/registered.json`, written by `pnpm fixtures` from the
 * server's registry): a live engine added to the server and not to the
 * tests fails here, not pass with fewer cases.
 */
describe("the engines the drivers' tests run on", () => {
  it("are every live engine the server registers, each once", () => {
    const live = registered.filter((engine) => !engine.synced).map((engine) => engine.id);
    const tested = REGISTERED.map((descriptor) => descriptor.id);
    expect([...tested].sort()).toEqual([...live].sort());
    expect(new Set(tested).size).toBe(tested.length);
  });

  it("hold the examples apart, each reading the languages of an engine the server registers", () => {
    const ids = registered.map((engine) => engine.id);
    for (const example of EXAMPLES) {
      expect({ id: example.id, registered: ids.includes(example.id) }).toEqual({
        id: example.id,
        registered: false,
      });
      expect(ids).toContain(example.speaks);
    }
  });
});
