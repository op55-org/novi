import { describe, expect, it } from "vitest";
import { describeEveryVisualization, PARTS } from "./every.ts";
import { registry } from "./helpers.ts";

/**
 * Every built-in visualization, held to the suite in `every.ts`, in the
 * parts `PARTS` names: this file holds the first, and that the parts are
 * every visualization of the registry, each once.
 */
describe("the parts of the suite", () => {
  it("are every built-in visualization, each once", () => {
    const ids = registry.list().map((definition) => definition.id);
    expect([...PARTS.flat()].sort()).toEqual([...ids].sort());
  });
});

describeEveryVisualization(registry, { part: PARTS[0] ?? [] });
