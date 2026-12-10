import { describe, expect, it } from "vitest";
import { drawWith } from "../src/index.ts";
import { faultsOf } from "./every.ts";
import { registry, staticContext } from "./helpers.ts";
import { KNOWN } from "./known.ts";

/**
 * The faults the suite finds and that are not mended yet (`known.ts`),
 * each kept as a skipped test under its name and reason: mended, its test
 * passes, and the suite fails until its entry is taken out.
 */
describe("known faults of the built-in visualizations", () => {
  for (const entry of KNOWN) {
    it.skip(`${entry.name} (${entry.reason})`, async () => {
      const { type, result, settings } = entry.example;
      const implementation = await registry.load(type);
      const made = result();
      expect(() => drawWith(implementation, type, made, settings, staticContext())).not.toThrow();
      expect(faultsOf(implementation, type, made, settings)).toEqual([]);
    });
  }

  it("each shows its fault in its example", async () => {
    for (const entry of KNOWN) {
      const { type, result, settings } = entry.example;
      const faults = faultsOf(await registry.load(type), type, result(), settings);
      expect(
        faults.some((fault) => entry.fault.test(fault)),
        entry.name,
      ).toBe(true);
    }
  });
});
