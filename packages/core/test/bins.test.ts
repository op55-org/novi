import { describe, expect, it } from "vitest";
import { binEdge, binEdges, binEnd, binIndex, binStart } from "../src/index.ts";

/** A generator of numbers from 0 to 1, the same sequence for the same seed. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("bins", () => {
  it("compute edges from the width's and origin's decimals", () => {
    expect(binEdges({ width: 0.1, origin: 0 })).toEqual({ a: 1, b: 0, p: 10 });
    expect(binEdges({ width: 2.5, origin: -0.25 })).toEqual({ a: 250, b: -25, p: 100 });
    expect(binEdges({ width: 5, origin: 3 })).toEqual({ a: 5, b: 3, p: 1 });
    expect(binEdges({ width: 1e-7, origin: 0 })).toEqual({ a: 1, b: 0, p: 1e7 });
    // Too many places: edges are k × width + origin.
    expect(binEdges({ width: 1e-20, origin: 0 })).toEqual({ a: 1e-20, b: 0, p: 1 });
  });

  it("put a number on an edge in the bin that edge starts", () => {
    // 0.6 / 0.1 is 5.999999999999999, but 0.6 is the edge of bin 6.
    const tenths = { width: 0.1, origin: 0 };
    expect(binIndex(0.6, tenths)).toBe(6);
    expect(binStart(0.6, tenths)).toBe(0.6);
    expect(binEnd(0.5, tenths)).toBe(0.6);
    expect(binStart(0.7, tenths)).toBe(0.7);
    expect(binEnd(0.7, tenths)).toBe(0.8);
    expect(binStart(-0.3, tenths)).toBe(-0.3);
    expect(binStart(0.30000000000000004, tenths)).toBe(0.3);
    expect(binStart(0.29999999999999993, tenths)).toBe(0.2);
  });

  it("hold every number in the one bin whose edges surround it", () => {
    const random = mulberry32(20261206);
    const widths = [0.1, 0.3, 0.07, 2.5, 1, 7, 0.001, 1e-7, 1 / 3, 1000];
    const origins = [0, 0.05, -0.3, 1, 1 / 7, -1000];
    for (let run = 0; run < 20_000; run++) {
      const width = widths[Math.floor(random() * widths.length)] as number;
      const origin = origins[Math.floor(random() * origins.length)] as number;
      const binning = { width, origin };
      const edges = binEdges(binning);
      // Values on edges, beside them, and anywhere, within a million bins of the origin.
      const k = Math.floor((random() - 0.5) * 2e6);
      const edge = binEdge(k, edges);
      const choices = [
        edge,
        edge + Number.EPSILON * Math.abs(edge),
        edge - Number.EPSILON * Math.abs(edge),
        origin + (random() - 0.5) * 2e6 * width,
      ];
      const value = choices[Math.floor(random() * choices.length)] as number;
      const index = binIndex(value, binning);
      const context = { width, origin, value };
      expect({ ...context, from: binEdge(index, edges) <= value }).toEqual({
        ...context,
        from: true,
      });
      expect({ ...context, to: value < binEdge(index + 1, edges) }).toEqual({
        ...context,
        to: true,
      });
      // A bin's start is in that bin, and its end starts the next.
      const start = binStart(value, binning);
      expect(binStart(start, binning)).toBe(start);
      expect(binIndex(binEnd(start, binning), binning)).toBe(index + 1);
    }
  });
});
