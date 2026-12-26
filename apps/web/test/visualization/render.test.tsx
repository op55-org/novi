import { resultStats } from "@novi/viz";
import { describe, expect, it } from "vitest";
import { rankedList } from "../../src/features/dev/rankedList.ts";
import { registry } from "./harness.tsx";

/** Its drawing, for each, is asked with its picture (`picture.test.tsx`). */
describe("every visualization", () => {
  it("brings an example of its own, which it fits", async () => {
    const without: string[] = [];
    for (const definition of [...registry.list(), rankedList]) {
      const example = await definition.example?.();
      if (example === undefined) {
        without.push(`${definition.id} brings no example`);
        continue;
      }
      const fit = definition.suitability(example.result.columns, resultStats(example.result));
      if (!fit.fits) without.push(`${definition.id} does not fit its example: ${fit.reason}`);
    }
    expect(without).toEqual([]);
  });
});
