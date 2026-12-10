import { describe, expect, it } from "vitest";
import { drawWith } from "../src/index.ts";
import { faultsOf, heldToSuite } from "./every.ts";
import { registry, staticContext } from "./helpers.ts";
import { KNOWN, type KnownFault } from "./known.ts";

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
      expect(() =>
        drawWith(implementation, type, result(), settings, staticContext()),
      ).not.toThrow();
      expect((await exampleFaults(entry)).filter((fault) => entry.fault.test(fault))).toEqual([]);
    });
  }

  it("each shows its fault in its example", async () => {
    for (const entry of KNOWN) {
      const faults = await exampleFaults(entry);
      expect(
        faults.some((fault) => entry.fault.test(fault)),
        entry.name,
      ).toBe(true);
    }
  }, 120_000);
});

/** What the suite finds in a known fault's example. */
async function exampleFaults(entry: KnownFault): Promise<string[]> {
  const { type, result, settings, every } = entry.example;
  const implementation = await registry.load(type);
  if (every !== true) return faultsOf(implementation, type, result(), settings);
  const held = heldToSuite(
    implementation,
    type,
    [{ name: "example", result: result() }],
    () => true,
  );
  return held.faults.map(({ fault }) => fault);
}
